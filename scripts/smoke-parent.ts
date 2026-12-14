import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../", import.meta.url));
const options = process.argv.slice(2);
if (options.length > 1 || (options.length === 1 && options[0] !== "--configured")) {
  throw new Error("Usage: bun run smoke:parent [--configured]");
}
const configured = options[0] === "--configured";
const tools = ["swarm_start", "swarm_inspect", "swarm_artifact_get"] as const;
const fixture = `swarm-parent-smoke:${randomUUID()}`;
const code = 'return { report: await swarm.artifacts.put("smoke.txt", swarm.input.fixture) };';
const request = { code, input: { fixture } };

const protocolEvent = z.object({
  type: z.string(),
  item: z.object({
    type: z.string(),
    server: z.string().optional(),
    tool: z.enum(tools).optional(),
    arguments: z.record(z.unknown()).optional(),
    error: z.unknown(),
    result: z.object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
      isError: z.boolean().optional(),
    }).nullish(),
  }).optional(),
});

function verify(stdout: string) {
  let swarmId: string | undefined;
  let reportId: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = protocolEvent.safeParse(JSON.parse(line));
    if (!event.success || event.data.type !== "item.completed") continue;
    const item = event.data.item;
    if (item?.type !== "mcp_tool_call" || item.server !== "swarm" || !item.tool) continue;

    const raw = item.result?.content.find(part => part.type === "text")?.text;
    if (item.error || item.result?.isError || raw === undefined) {
      throw new Error(`${item.tool} failed: ${raw ?? JSON.stringify(item.error) ?? "missing result"}`);
    }
    const result = z.record(z.unknown()).parse(JSON.parse(raw));

    switch (item.tool) {
      case "swarm_start":
        if (swarmId || item.arguments?.code !== code ||
            z.object({ fixture: z.literal(fixture) }).strict().safeParse(item.arguments?.input).success === false) {
          throw new Error("The parent must start exactly one mission with the smoke fixture");
        }
        swarmId = z.string().min(1).parse(result.swarmId);
        break;
      case "swarm_inspect":
        if (!swarmId || item.arguments?.swarmId !== swarmId) throw new Error("Unexpected mission in inspection");
        if (result.status === "failed" || result.status === "interrupted") {
          throw new Error(`Smoke mission ${result.status}: ${String(result.error ?? "no details")}`);
        }
        if (result.status === "completed") {
          z.tuple([]).parse(result.turns);
          z.null().parse(result.usage);
          reportId = z.object({ report: z.string().min(1) }).parse(result.output).report;
        }
        break;
      case "swarm_artifact_get":
        if (!swarmId || !reportId || item.arguments?.swarmId !== swarmId ||
            item.arguments.id !== reportId || result.id !== reportId || result.text !== fixture) {
          throw new Error("The fetched artifact did not match the completed smoke mission");
        }
        return { swarmId, reportId, workerTurns: 0 };
    }
  }
  throw new Error("Codex did not complete the MCP start, inspect, and artifact fetch sequence");
}

const workspace = configured ? undefined : await mkdtemp(join(tmpdir(), "swarm-parent-smoke-"));
try {
  const args = ["codex", "-a", "never", "exec", "--ephemeral", "--json", "-s", "read-only"];
  if (workspace) {
    // These invocation overrides are scoped to this local server and three tools.
    const launch = [
      `command=${JSON.stringify(process.execPath)}`,
      `args=${JSON.stringify([join(root, "src/server.ts")])}`,
      `enabled_tools=${JSON.stringify(tools)}`,
      'default_tools_approval_mode="approve"',
      `env={SWARM_WORKSPACE_ROOT=${JSON.stringify(workspace)}}`,
    ];
    args.push("-c", `mcp_servers.swarm={${launch.join(",")}}`);
  }
  args.push("-");
  const prompt = [
    "Run one local MCP smoke check. Use only the tools from the swarm MCP server. Do not edit files or run shell commands.",
    `Call swarm_start exactly once with these exact JSON arguments: ${JSON.stringify(request)}`,
    "Call swarm_inspect with the returned swarmId until its status is completed. If the mission fails or a tool errors, stop and report the error.",
    "Call swarm_artifact_get with that swarmId and the id from completed output.report. Then stop.",
  ].join("\n");
  const child = Bun.spawn(args, { cwd: root, stdin: new Blob([prompt]), stdout: "pipe",
    stderr: "inherit", timeout: 120_000 });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`Codex exited with status ${exitCode}`);
  const result = verify(stdout);
  console.log(`Parent MCP smoke passed. Mission ${result.swarmId}. Artifact ${result.reportId}. Worker turns: 0.`);
} finally {
  if (workspace) await rm(workspace, { recursive: true, force: true });
}
