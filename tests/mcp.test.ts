import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const clients = new Set<Client>();
let workspace: string | undefined;
afterEach(async () => {
  try {
    await Promise.all([...clients].map(client => client.close()));
  } finally {
    clients.clear();
    if (workspace) await rm(workspace, { recursive: true, force: true });
    workspace = undefined;
  }
});

async function connect(overrides: Record<string, string> = {}) {
  workspace ??= await mkdtemp(join(tmpdir(), "workflow-mcp-contract-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [process.env.WORKFLOW_TEST_ENTRYPOINT ?? "src/server.ts"],
    env: { WORKFLOW_WORKSPACE_ROOT: workspace, ...overrides },
    stderr: "pipe",
  });
  const session = new Client({ name: "workflow-contract", version: "0.1.0" });
  clients.add(session);
  await session.connect(transport);
  return session;
}

type Inspect = {
  status: string;
  events: { type: string; seq: number }[];
  nextAfter: number;
  hasMore: boolean;
  error?: string;
  output?: { report?: string; decision?: string; ephemeral?: string };
  artifacts: { name: string; id: string }[];
};

async function call<T>(session: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await session.callTool({ name, arguments: args });
  const content = result.content as { type: string; text?: string }[];
  const output = content.find(item => item.type === "text")?.text;
  if (result.isError || output === undefined) throw new Error(output ?? name);
  return JSON.parse(output) as T;
}

async function until(
  session: Client, missionId: string, accept: (state: Inspect) => boolean, timeout = 8_000,
) {
  const deadline = Date.now() + timeout;
  do {
    const state = await call<Inspect>(session, "workflow_inspect", { missionId });
    if (accept(state)) return state;
    if (state.status === "failed") throw new Error(JSON.stringify(state));
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error("Mission did not reach the expected state");
}

test("stdio MCP exposes five tools, delivers checkpoint steering and reads published artifacts", async () => {
  const session = await connect();
  expect(session.getServerVersion()?.name).toBe("agent-workflow-runner");
  expect((await session.listTools()).tools.map(x => x.name).sort()).toEqual(
    ["workflow_artifact_get", "workflow_inspect", "workflow_start", "workflow_steer", "workflow_stop"],
  );
  const { missionId } = await call<{ missionId: string }>(session, "workflow_start", {
    input: { question: "original" },
    code: `
      console.log("workflow output belongs off the MCP transport");
      await new Promise(resolve => setTimeout(resolve, 750));
      const control = await workflow.checkpoint({ question: workflow.input.question });
      const decision = control.directive ?? workflow.input.question;
      const report = await workflow.artifacts.put("report.md", "# " + decision);
      return { report, decision };
    `,
  });
  const ack = await call<{ status: string }>(session, "workflow_steer", {
    missionId, text: "revised question",
  });
  expect(ack.status).toBe("queued");
  const state = await until(session, missionId, x => x.status === "completed");
  expect(state.output?.decision).toBe("revised question");
  const id = state.output?.report;
  if (!id) throw new Error("Missing report ID");
  expect(state.artifacts).toContainEqual({ name: "report.md", id });
  const artifact = await call<object>(session, "workflow_artifact_get", { missionId, id });
  expect(JSON.stringify(artifact)).toContain("# revised question");

  expect(state.events.some(event => event.type === "checkpoint")).toBe(true);
  const last = state.events.at(-1)?.seq;
  expect(last).toBeDefined();
  const next = await call<Inspect>(session, "workflow_inspect", { missionId, after: last });
  expect(next.events).toEqual([]);
}, 12_000);

async function scopedFixture(code: string, timeoutMs = 20_000) {
  workspace ??= await mkdtemp(join(tmpdir(), "workflow-mcp-contract-"));
  const root = join(workspace, "mission");
  await mkdir(root, { mode: 0o700 });
  const codePath = join(workspace, "workflow.js");
  await writeFile(codePath, code);
  const policy = {
    name: "synthetic",
    codePath,
    sha256: createHash("sha256").update(code).digest("hex"),
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", minLength: 1 } },
      required: ["question"],
      additionalProperties: false,
    },
    timeoutMs,
  };
  return {
    root,
    policy,
    connect: (overrides = {}, rootOverride = root) => connect({
      WORKFLOW_WORKSPACE_ROOT: rootOverride,
      WORKFLOW_MISSION_POLICY: JSON.stringify({ ...policy, ...overrides }),
    }),
    args: { name: policy.name, input: { question: "fixture" } },
  };
}

async function receipt(root: string) {
  const path = join(root, ".workflow-result.json");
  const deadline = Date.now() + 8_000;
  do {
    try {
      return JSON.parse(await readFile(path, "utf8")) as { missionId: string; status: string };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error("Missing terminal receipt");
}

test("scoped MCP publishes a strict start schema and writes artifacts and a terminal receipt", async () => {
  const fixture = await scopedFixture(`
    const report = await workflow.artifacts.put("report.md", "# " + workflow.input.question);
    return { report };
  `);
  const session = await fixture.connect();
  const tools = (await session.listTools()).tools;
  expect(tools).toHaveLength(5);
  const start = tools.find(tool => tool.name === "workflow_start")?.inputSchema;
  expect(start).toMatchObject({
    type: "object",
    properties: { name: { const: fixture.policy.name }, input: { type: "object" } },
    required: ["name", "input"],
    additionalProperties: false,
  });
  expect(Object.keys(start?.properties ?? {})).toEqual(["name", "input"]);
  const { missionId } = await call<{ missionId: string }>(session, "workflow_start", fixture.args);
  expect(JSON.parse(await readFile(join(fixture.root, ".workflow-launch.json"), "utf8"))).toEqual({ missionId });
  const state = await until(session, missionId, x => x.status === "completed");
  const id = state.output?.report;
  if (!id) throw new Error("Missing report ID");
  expect(state.artifacts).toContainEqual({ name: "report.md", id });
  expect(await call(session, "workflow_artifact_get", { missionId, id })).toEqual({ id, text: "# fixture" });
  expect(await readFile(join(fixture.root, "artifacts", "report.md"), "utf8")).toBe("# fixture");
  expect(await receipt(fixture.root)).toEqual({ missionId, status: "completed" });
}, 12_000);

test("scoped MCP rejects invalid requests, corrupt code and pre-existing stop markers before claiming", async () => {
  const fixture = await scopedFixture("return workflow.input;");
  const session = await fixture.connect();
  for (const [args, error] of [
    [{ ...fixture.args, code: "return null;" }, /code/],
    [{ ...fixture.args, name: "wrong" }, /name/],
    [{ name: fixture.args.name }, /input/],
    [{ ...fixture.args, input: [] }, /input/],
    [{ ...fixture.args, input: {} }, /required property/],
    [{ ...fixture.args, input: { question: 1 } }, /must be string/],
    [{ ...fixture.args, input: JSON.parse('{"question":"ok","__proto__":{}}') }, /additional properties/],
  ] as const) {
    expect(await call(session, "workflow_start", args).catch(String)).toMatch(error);
  }
  const badHash = await fixture.connect({ sha256: "0".repeat(64) });
  await expect(call(badHash, "workflow_start", fixture.args)).rejects.toThrow(/SHA-256/);
  const directoryCode = await fixture.connect({ codePath: fixture.root });
  await expect(call(directoryCode, "workflow_start", fixture.args)).rejects.toThrow(/regular file/);
  const alias = join(fixture.root, "alias.js");
  await symlink(fixture.policy.codePath, alias);
  const symlinkCode = await fixture.connect({ codePath: alias });
  await expect(call(symlinkCode, "workflow_start", fixture.args)).rejects.toThrow(/ELOOP/);
  await chmod(fixture.root, 0o755);
  await expect(call(session, "workflow_start", fixture.args)).rejects.toThrow(/private directory/);
  await chmod(fixture.root, 0o700);
  await writeFile(join(fixture.root, ".swarm-stop"), "");
  await expect(call(session, "workflow_start", fixture.args)).rejects.toThrow(/\.swarm-stop/);
  await expect(readFile(join(fixture.root, ".workflow-launch.json"))).rejects.toThrow(/ENOENT/);
  await expect(readFile(join(fixture.root, ".workflow-result.json"))).rejects.toThrow(/ENOENT/);
}, 12_000);

test("scoped MCP fails startup for malformed or incomplete policy configuration", async () => {
  const fixture = await scopedFixture("return null;");
  await expect(connect({ WORKFLOW_MISSION_POLICY: "" })).rejects.toThrow();
  await expect(fixture.connect({}, "")).rejects.toThrow();
  await expect(fixture.connect({}, "relative")).rejects.toThrow();
  await expect(fixture.connect({ codePath: "relative.js" })).rejects.toThrow();
  await expect(fixture.connect({ unexpected: true })).rejects.toThrow();
  await expect(fixture.connect({ inputSchema: { type: "unrecognized" } })).rejects.toThrow();
  await expect(fixture.connect({ timeoutMs: 0 })).rejects.toThrow();
}, 12_000);

test("scoped concurrent starts and reconnects share a persistent claim but no mission objects", async () => {
  const fixture = await scopedFixture("return workflow.input;");
  const first = await fixture.connect();
  const second = await fixture.connect();
  const sessions = [first, first, second];
  const starts = await Promise.allSettled(sessions.map(session =>
    call<{ missionId: string }>(session, "workflow_start", fixture.args),
  ));
  const successful = starts.flatMap((result, index) => {
    if (result.status === "fulfilled") return [{ session: sessions[index], missionId: result.value.missionId }];
    expect(String(result.reason)).toMatch(/already claimed/);
    return [];
  });
  expect(successful).toHaveLength(1);
  const [{ session, missionId }] = successful;
  await until(session, missionId, state => state.status === "completed");
  expect(await receipt(fixture.root)).toEqual({ missionId, status: "completed" });
  await Promise.all([first.close(), second.close()]);
  const reconnect = await fixture.connect();
  await expect(call(reconnect, "workflow_start", fixture.args)).rejects.toThrow(/already claimed/);
  for (const [name, args] of [
    ["workflow_inspect", { missionId }],
    ["workflow_stop", { missionId }],
    ["workflow_steer", { missionId, text: "ignored" }],
    ["workflow_artifact_get", { missionId, id: "ignored" }],
  ] as const) {
    await expect(call(reconnect, name, args)).rejects.toThrow(/Unknown mission/);
  }
}, 12_000);

test("scoped MCP fences an uncertain launch with an empty claim", async () => {
  const fixture = await scopedFixture("return null;");
  const claimPath = join(fixture.root, ".workflow-launch.json");
  await writeFile(claimPath, "", { flag: "wx" });
  const session = await fixture.connect();
  await expect(call(session, "workflow_start", fixture.args)).rejects.toThrow(/already claimed/);
  expect(await readFile(claimPath, "utf8")).toBe("");
  await expect(readFile(join(fixture.root, ".workflow-result.json"))).rejects.toThrow(/ENOENT/);
});

test("scoped deadline interrupts a non-yielding workflow and records the result", async () => {
  const fixture = await scopedFixture("while (true) {}", 750);
  const session = await fixture.connect();
  const { missionId } = await call<{ missionId: string }>(session, "workflow_start", fixture.args);
  const state = await until(session, missionId, x => x.status === "interrupted");
  expect(state.error).toMatch(/deadline exceeded/);
  expect(await receipt(fixture.root)).toEqual({ missionId, status: "interrupted" });
}, 12_000);

for (const method of ["workflow_stop", ".swarm-stop", "connection close"] as const) {
  test(`scoped ${method} interrupts a running workflow and writes a terminal receipt`, async () => {
    const fixture = await scopedFixture(`
      await workflow.artifacts.put("started.txt", "started");
      await new Promise(resolve => setInterval(resolve, 300_000));
    `);
    const session = await fixture.connect();
    const { missionId } = await call<{ missionId: string }>(session, "workflow_start", fixture.args);
    await until(session, missionId, state => state.artifacts.some(x => x.name === "started.txt"));
    if (method === "workflow_stop") {
      expect(await call(session, method, { missionId })).toEqual({ status: "interrupted" });
    } else if (method === ".swarm-stop") {
      await writeFile(join(fixture.root, method), "");
      const state = await until(session, missionId, x => x.status === "interrupted");
      expect(state.error).toMatch(/\.swarm-stop/);
    } else {
      await session.close();
    }
    expect(await receipt(fixture.root)).toEqual({ missionId, status: "interrupted" });
    expect(await readFile(join(fixture.root, "artifacts", "started.txt"), "utf8")).toBe("started");
  }, 12_000);
}

test("MCP forwards the top-level persistence option to worker thread creation", async () => {
  workspace ??= await mkdtemp(join(tmpdir(), "workflow-mcp-contract-"));
  const executable = join(workspace, "codex-stub");
  await writeFile(executable, `#!${process.execPath}\n` + `
    import { createInterface } from "node:readline";
    let ephemeral;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ id, result }));
      switch (method) {
        case "initialize":
          reply({ codexHome: process.cwd() });
          break;
        case "thread/start":
          ephemeral = params.ephemeral;
          reply({ thread: { id: "worker-thread" } });
          break;
        case "turn/start":
          reply({ turn: {
            id: "worker-turn",
            status: "completed",
            items: [{ id: "message", type: "agentMessage", text: JSON.stringify(ephemeral) ?? "missing" }],
          } });
          break;
        default:
          console.log(JSON.stringify({ id, error: { code: -32601, message: "Method not found" } }));
      }
    }
  `, { mode: 0o700 });
  const session = await connect({ WORKFLOW_CODEX_BIN: executable, WORKFLOW_CODEX_PROXY: "0" });
  for (const persist of [undefined, false, true]) {
    const { missionId } = await call<{ missionId: string }>(session, "workflow_start", {
      input: { persist: true },
      ...(persist === undefined ? {} : { persist }),
      code: `
        const worker = workflow.agent({ id: "worker", model: "scout", instructions: "Read the input" });
        const result = await worker.ask({ prompt: "Read the input" }).result();
        if (result.status !== "completed") throw new Error(result.error ?? result.status);
        return { ephemeral: result.text };
      `,
    });
    const state = await until(session, missionId, state => state.status === "completed");
    expect(state.output?.ephemeral).toBe(JSON.stringify(persist !== true));
  }
}, 12_000);

test("MCP stops a workflow whose JavaScript does not yield", async () => {
  const session = await connect();
  const { missionId } = await call<{ missionId: string }>(session, "workflow_start", {
    code: `while (true) {}`,
    input: {},
  });
  await Bun.sleep(300);
  await call(session, "workflow_stop", { missionId });
  await until(session, missionId, state => state.status === "interrupted", 10_000);
}, 15_000);

test("inspection cursors drain a burst of events without duplicates or gaps", async () => {
  const session = await connect();
  const { missionId } = await call<{ missionId: string }>(session, "workflow_start", {
    code: `for (let index = 0; index < 107; index++) await workflow.checkpoint({ index });`,
    input: {},
  });
  const first = await until(session, missionId, state => state.status === "completed");
  expect(first.events).toHaveLength(100);
  expect(first.nextAfter).toBe(100);
  expect(first.hasMore).toBe(true);
  const last = await call<Inspect>(session, "workflow_inspect", { missionId, after: first.nextAfter });
  expect(last.events.map(event => event.seq)).toEqual([101, 102, 103, 104, 105, 106, 107]);
  expect(last.nextAfter).toBe(107);
  expect(last.hasMore).toBe(false);
}, 12_000);
