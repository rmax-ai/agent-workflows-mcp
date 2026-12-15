import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Json, MissionCommand, MissionMessage } from "../src/contract";

const runner = fileURLToPath(new URL("../src/runner.ts", import.meta.url));
const workflow = `
  const agents = workflow.input.agents.map(id =>
    workflow.agent({ id, model: "scout", instructions: id }));
  return await Promise.all(agents.map(async agent => {
    const first = await agent.ask({ prompt: "First prompt\\nwith context" }).result();
    const second = await agent.ask({ prompt: "Follow-up" }).result();
    return [first.error ?? first.status, second.error ?? second.status];
  }));
`;

const stub = String.raw`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.STUB_HOME;
const unsupported = process.env.STUB_UNSUPPORTED === "1";
const section = { id: "workflow-section", name: "Agent Workflows" };
const sectionFile = join(home, "section");
const log = join(home, "rpc.ndjson");
const workspace = process.cwd();
const threads = new Map();
const emit = message => console.log(JSON.stringify(message));

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  appendFileSync(log, JSON.stringify({ workspace, method, params }) + "\n");
  const reply = (result = {}) => emit({ id, result });
  const reject = (code, message) => emit({ id, error: { code, message } });
  const thread = threads.get(params.threadId);
  switch (method) {
    case "initialize":
      reply({ codexHome: home });
      break;
    case "thread/start": {
      const threadId = basename(workspace) + "/" + params.developerInstructions;
      threads.set(threadId, { turns: 0, ephemeral: params.ephemeral, persisted: false, pendingMetadata: new Set() });
      reply({ thread: { id: threadId } });
      break;
    }
    case "turn/start": {
      const turnId = String(++thread.turns);
      reply({ turn: { id: turnId, status: "inProgress" } });
      const complete = () => {
        thread.persisted = !thread.ephemeral;
        emit({ method: "turn/completed", params: {
          threadId: params.threadId, turn: { id: turnId, status: "completed", items: [] },
        } });
      };
      if (turnId === "1" && params.threadId.endsWith("/delayed")) {
        thread.complete = complete;
      } else if (turnId === "1" && params.threadId.endsWith("/timeout")) {
        setTimeout(complete, 650);
      } else {
        complete();
      }
      break;
    }
    case "threadSection/list":
      if (unsupported) {
        reject(-32601, "Method not found");
      } else if (params.cursor === null) {
        reply({ data: [{ id: "user-section", name: "Personal" }], nextCursor: "second" });
      } else if (params.cursor === "second") {
        reply({ data: existsSync(sectionFile) ? [section] : [], nextCursor: null });
      } else {
        reject(-32602, "Unexpected cursor");
      }
      break;
    case "threadSection/create":
      // Capture the absent state before committing so overlapping initial lookups
      // can race even though the fixture uses a single file as its store.
      if (existsSync(sectionFile)) throw new Error("Agent Workflows section already exists");
      setTimeout(() => {
        writeFileSync(sectionFile, "", { flag: "wx" });
        reply({ section });
      }, 100);
      break;
    case "thread/name/set":
    case "thread/section/move":
      if (thread.ephemeral) {
        reject(-32602, "Ephemeral thread does not support metadata");
        break;
      }
      if (params.threadId.endsWith("/timeout")) break;
      if (!thread.persisted) {
        reject(-32602, "no rollout found for thread id " + params.threadId);
        thread.pendingMetadata.add(method);
        if (thread.pendingMetadata.size === 2) thread.complete();
      } else {
        reply();
      }
      break;
    default:
      reject(-32601, "Method not found");
  }
}
`;

async function fixture(unsupported = false) {
  const home = await mkdtemp(join(tmpdir(), "workflow-codex-test-"));
  const executable = join(home, "codex-stub");
  await writeFile(executable, `#!${process.execPath}\n${stub}`, { mode: 0o700 });
  async function mission(id: string, input: Record<string, Json>, persist?: boolean) {
    const workspace = join(home, id);
    await mkdir(workspace);
    const terminal = Promise.withResolvers<Extract<MissionMessage, { kind: "terminal" }>>();
    const start: MissionCommand = {
      kind: "start", id, code: workflow, input, ...(persist === undefined ? {} : { persist }),
    };
    const child = Bun.spawn([process.execPath, runner], {
      cwd: workspace,
      env: {
        ...process.env, STUB_HOME: home,
        WORKFLOW_CODEX_BIN: executable, WORKFLOW_CODEX_PROXY: "0", STUB_UNSUPPORTED: unsupported ? "1" : "0",
      },
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
      ipc(message: MissionMessage) {
        if (message.kind === "terminal") terminal.resolve(message);
      },
      timeout: 4_000,
    });
    try {
      child.send(start);
      expect(await Promise.race([
        terminal.promise,
        child.exited.then(code => { throw new Error(`Mission exited before reporting a result (${code})`); }),
      ])).toEqual({
        kind: "terminal",
        status: "completed",
        output: (input.agents as string[]).map(() => ["completed", "completed"]),
      });
    } finally {
      child.disconnect();
      await child.exited;
    }
    return workspace;
  }
  async function requests() {
    return (await readFile(join(home, "rpc.ndjson"), "utf8")).trim().split("\n").map(line =>
      JSON.parse(line) as {
        workspace: string;
        method: string;
        params: Record<string, unknown>;
      });
  }
  return { mission, requests, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("workers default to ephemeral threads and reuse them across turns without metadata RPCs", async () => {
  const fx = await fixture();
  try {
    const mission = "abcdef12-0";
    const workspace = await fx.mission(mission, { agents: ["reader"], title: "Survey the evidence" });
    const requests = await fx.requests();
    const starts = requests.filter(r => r.method === "thread/start");
    expect(starts).toHaveLength(1);
    expect(starts[0].params).toMatchObject({
      cwd: workspace, developerInstructions: "reader", approvalPolicy: "never", sandbox: "workspace-write", ephemeral: true,
    });
    expect(requests.filter(r => r.method === "turn/start").map(r => r.params.threadId))
      .toEqual([`${mission}/reader`, `${mission}/reader`]);
    expect(requests.filter(r => r.method.startsWith("threadSection/") ||
      r.method === "thread/name/set" || r.method === "thread/section/move")).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});

test("concurrent durable missions share a paginated Agent Workflows section and title their reusable workers", async () => {
  const fx = await fixture();
  try {
    const missions = await Promise.allSettled([
      fx.mission("cafef00d-1", { title: "  Survey\n the\t evidence ", question: "ignored", agents: ["reader", "delayed"] }, true),
      fx.mission("b01df00d-2", { title: false, question: "Compare sources", agents: ["reviewer"] }, true),
    ]);
    const workspaces = missions.map(mission => {
      if (mission.status === "rejected") throw mission.reason;
      return mission.value;
    });
    const requests = await fx.requests();
    expect(requests.filter(r => r.method === "threadSection/create").map(r => r.params))
      .toEqual([{ name: "Agent Workflows" }]);
    for (const workspace of workspaces) {
      const calls = requests.filter(r => r.workspace === workspace);
      expect(calls.filter(r => r.method === "threadSection/list").map(r => r.params.cursor))
        .toEqual([null, "second"]);
      for (const { params } of calls.filter(r => r.method === "thread/start")) {
        expect(params).toMatchObject({
          cwd: workspace, approvalPolicy: "never", sandbox: "workspace-write", ephemeral: false,
        });
        const agent = params.developerInstructions;
        const mission = basename(workspace);
        const threadId = `${mission}/${agent}`;
        const threadCalls = calls.filter(r => r.params.threadId === threadId);
        expect(threadCalls[0].method).toBe("turn/start");
        const titles = threadCalls.filter(r => r.method === "thread/name/set").map(r => r.params.name);
        const title = mission.startsWith("cafe") ? "Survey the evidence" : "Compare sources";
        const expected = `${title} · ${mission.slice(0, 8)} · ${agent}`;
        expect(titles).toEqual(agent === "delayed" ? [expected, expected] : [expected]);
        const moves = threadCalls.filter(r => r.method === "thread/section/move");
        expect(moves.map(r => r.params.sectionId))
          .toEqual(Array(agent === "delayed" ? 2 : 1).fill("workflow-section"));
        expect(threadCalls.filter(r => r.method === "turn/start")).toHaveLength(2);
      }
      expect(calls.filter(r => r.method === "thread/start")).toHaveLength(workspace === workspaces[0] ? 2 : 1);
    }
  } finally {
    await fx.cleanup();
  }
});

test("unsupported sections and an unanswered title RPC leave subsequent worker turns usable", async () => {
  const fx = await fixture(true);
  try {
    await fx.mission("12345678-3", { title: " ", agents: ["reader", "timeout"] }, true);
    const requests = await fx.requests();
    expect(requests.filter(r => r.method === "threadSection/list")).toHaveLength(1);
    expect(requests.some(r => r.method === "threadSection/create" || r.method === "thread/section/move")).toBe(false);
    expect(requests.filter(r => r.method === "thread/name/set").map(r => r.params.name).sort()).toEqual([
      "First prompt with context · 12345678 · reader",
      "First prompt with context · 12345678 · timeout",
    ]);
    expect(requests.filter(r => r.method === "turn/start")).toHaveLength(4);
  } finally {
    await fx.cleanup();
  }
});
