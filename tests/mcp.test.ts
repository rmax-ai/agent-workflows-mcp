import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let client: Client | undefined;
let workspace: string | undefined;
afterEach(async () => {
  await client?.close();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

async function connect() {
  workspace = await mkdtemp(join(tmpdir(), "swarm-mcp-contract-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [process.env.SWARM_TEST_ENTRYPOINT ?? "src/server.ts"],
    env: { SWARM_WORKSPACE_ROOT: workspace },
    stderr: "pipe",
  });
  const session = new Client({ name: "swarm-contract", version: "0.1.0" });
  client = session;
  await session.connect(transport);
  return session;
}

type Inspect = {
  status: string;
  events: { type: string; seq: number }[];
  nextAfter: number;
  hasMore: boolean;
  output?: { report?: string; decision?: string };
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
  session: Client, swarmId: string, accept: (state: Inspect) => boolean, timeout = 8_000,
) {
  const deadline = Date.now() + timeout;
  do {
    const state = await call<Inspect>(session, "swarm_inspect", { swarmId });
    if (accept(state)) return state;
    if (state.status === "failed") throw new Error(JSON.stringify(state));
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error("Mission did not reach the expected state");
}

test("stdio MCP exposes five tools, delivers checkpoint steering and reads published artifacts", async () => {
  const session = await connect();
  expect((await session.listTools()).tools.map(x => x.name).sort()).toEqual(
    ["swarm_artifact_get", "swarm_inspect", "swarm_start", "swarm_steer", "swarm_stop"],
  );
  const { swarmId } = await call<{ swarmId: string }>(session, "swarm_start", {
    input: { question: "original" },
    code: `
      console.log("workflow output belongs off the MCP transport");
      await new Promise(resolve => setTimeout(resolve, 750));
      const control = await swarm.checkpoint({ question: swarm.input.question });
      const decision = control.directive ?? swarm.input.question;
      const report = await swarm.artifacts.put("report.md", "# " + decision);
      return { report, decision };
    `,
  });
  const ack = await call<{ status: string }>(session, "swarm_steer", {
    swarmId, text: "revised question",
  });
  expect(ack.status).toBe("queued");
  const state = await until(session, swarmId, x => x.status === "completed");
  expect(state.output?.decision).toBe("revised question");
  const id = state.output?.report;
  if (!id) throw new Error("Missing report ID");
  expect(state.artifacts).toContainEqual({ name: "report.md", id });
  const artifact = await call<object>(session, "swarm_artifact_get", { swarmId, id });
  expect(JSON.stringify(artifact)).toContain("# revised question");

  expect(state.events.some(event => event.type === "checkpoint")).toBe(true);
  const last = state.events.at(-1)?.seq;
  expect(last).toBeDefined();
  const next = await call<Inspect>(session, "swarm_inspect", { swarmId, after: last });
  expect(next.events).toEqual([]);
}, 12_000);

test("MCP stops a workflow whose JavaScript does not yield", async () => {
  const session = await connect();
  const { swarmId } = await call<{ swarmId: string }>(session, "swarm_start", {
    code: `while (true) {}`,
    input: {},
  });
  await Bun.sleep(300);
  await call(session, "swarm_stop", { swarmId });
  await until(session, swarmId, state => state.status === "interrupted", 10_000);
}, 15_000);

test("inspection cursors drain a burst of events without duplicates or gaps", async () => {
  const session = await connect();
  const { swarmId } = await call<{ swarmId: string }>(session, "swarm_start", {
    code: `for (let index = 0; index < 107; index++) await swarm.checkpoint({ index });`,
    input: {},
  });
  const first = await until(session, swarmId, state => state.status === "completed");
  expect(first.events).toHaveLength(100);
  expect(first.nextAfter).toBe(100);
  expect(first.hasMore).toBe(true);
  const last = await call<Inspect>(session, "swarm_inspect", { swarmId, after: first.nextAfter });
  expect(last.events.map(event => event.seq)).toEqual([101, 102, 103, 104, 105, 106, 107]);
  expect(last.nextAfter).toBe(107);
  expect(last.hasMore).toBe(false);
}, 12_000);
