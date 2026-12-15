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
const serverId = "agent_workflows";
const tools = ["workflow_start", "workflow_inspect", "workflow_artifact_get"] as const;
const fixture = `workflow-parent-smoke:${randomUUID()}`;
const code = 'return { report: await workflow.artifacts.put("smoke.txt", workflow.input.fixture) };';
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
  let missionId: string | undefined;
  let reportId: string | undefined;
  let fetchedReportId: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = protocolEvent.safeParse(JSON.parse(line));
    if (!event.success || event.data.type !== "item.completed") continue;
    const item = event.data.item;
    if (item?.type !== "mcp_tool_call" || item.server !== serverId || !item.tool) continue;

    const raw = item.result?.content.find(part => part.type === "text")?.text;
    if (item.error || item.result?.isError || raw === undefined) {
      throw new Error(`${item.tool} failed: ${raw ?? JSON.stringify(item.error) ?? "missing result"}`);
    }
    const result = z.record(z.unknown()).parse(JSON.parse(raw));

    switch (item.tool) {
      case "workflow_start":
        if (missionId || item.arguments?.code !== code ||
            z.object({ fixture: z.literal(fixture) }).strict().safeParse(item.arguments?.input).success === false) {
          throw new Error("The parent must start exactly one mission with the smoke fixture");
        }
        missionId = z.string().min(1).parse(result.missionId);
        break;
      case "workflow_inspect":
        if (!missionId || item.arguments?.missionId !== missionId) throw new Error("Unexpected mission in inspection");
        if (result.status === "failed" || result.status === "interrupted") {
          throw new Error(`Smoke mission ${result.status}: ${String(result.error ?? "no details")}`);
        }
        if (result.status === "completed") {
          z.tuple([]).parse(result.turns);
          z.null().parse(result.usage);
          reportId = z.object({ report: z.string().min(1) }).parse(result.output).report;
        }
        break;
      case "workflow_artifact_get":
        if (!missionId || !reportId || item.arguments?.missionId !== missionId ||
            item.arguments.id !== reportId || result.id !== reportId || result.text !== fixture) {
          throw new Error("The fetched artifact did not match the completed smoke mission");
        }
        fetchedReportId = reportId;
        break;
    }
  }
  if (missionId && fetchedReportId) return { missionId, reportId: fetchedReportId, workerTurns: 0 };
  throw new Error("Codex did not complete the MCP start, inspect, and artifact fetch sequence");
}

const workspace = configured ? undefined : await mkdtemp(join(tmpdir(), "workflow-parent-smoke-"));
try {
  const args = ["codex", "-a", "never", "exec", "--ephemeral", "--json", "-s", "read-only"];
  if (workspace) {
    // These invocation overrides are scoped to this local server and three tools.
    const launch = [
      `command=${JSON.stringify(process.execPath)}`,
      `args=${JSON.stringify([join(root, "src/server.ts")])}`,
      `enabled_tools=${JSON.stringify(tools)}`,
      'default_tools_approval_mode="approve"',
      `env={WORKFLOW_WORKSPACE_ROOT=${JSON.stringify(workspace)}}`,
    ];
    args.push("-c", `mcp_servers.${serverId}={${launch.join(",")}}`);
  }
  args.push("-");
  const prompt = [
    `Run one local MCP smoke check. Use only the tools from the ${serverId} MCP server. Do not edit files or run shell commands.`,
    `Call workflow_start exactly once with these exact JSON arguments: ${JSON.stringify(request)}`,
    "Call workflow_inspect with the returned missionId until its status is completed. If the mission fails or a tool errors, stop and report the error.",
    "Call workflow_artifact_get with that missionId and the id from completed output.report. Then stop.",
  ].join("\n");
  const child = Bun.spawn(args, { cwd: root, stdin: new Blob([prompt]), stdout: "pipe",
    stderr: "inherit", timeout: 120_000 });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`Codex exited with status ${exitCode}`);
  const result = verify(stdout);
  console.log(`Parent MCP smoke passed. Mission ${result.missionId}. Artifact ${result.reportId}. Worker turns: 0.`);
} finally {
  if (workspace) await rm(workspace, { recursive: true, force: true });
}
