import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type MissionEvent = {
  seq: number;
  type: string;
  turnId?: string;
  agentId?: string;
  budget?: { policy?: string };
  state?: unknown;
};
type Inspection = {
  status: string;
  events: MissionEvent[];
  hasMore?: boolean;
  artifacts: { name: string; id: string }[];
  output?: unknown;
  error?: string;
};

const name = process.argv[2] ?? "execution";
if (!["execution", "supervision", "budget"].includes(name)) {
  throw new Error("Choose execution, supervision, or budget");
}
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [process.env.WORKFLOW_EXPERIMENT_ENTRYPOINT ?? "src/server.ts"],
  env: Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )),
  stderr: "inherit",
});
const client = new Client({ name: "workflow-live-experiments", version: "0.1.0" });
const deadline = Date.now() + 8 * 60_000;
const revisedFocus = "Focus only on weak ETags and If-None-Match in RFC 9110 section 13.1.2.";
const question =
  "Based on the primary source RFC 9110 (https://www.rfc-editor.org/rfc/rfc9110.html#section-13), compare If-None-Match and If-Match for GET, including 304 versus 412. Section 13.1.1 uses strong comparison for If-Match. Section 13.1.2 uses weak comparison for If-None-Match and specifies 304 for a matching GET or HEAD and 412 for other methods. Distinguish the supplied source excerpts from external source verification.";

async function call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name: tool, arguments: args });
  const content = result.content as { type: string; text?: string }[];
  const output = content.find(item => item.type === "text")?.text;
  if (result.isError || output === undefined) throw new Error(output ?? tool);
  return JSON.parse(output) as T;
}

const budgetCode = `
const worker = workflow.agent({ id: "budget-researcher", model: "scout", effort: "low",
  instructions: "Use the supplied RFC 9110 source information and label its limits." });
const first = await worker.ask({
  prompt: "Give a two-sentence initial scope for the study: " + workflow.input.question,
  budget: { tokens: 1, policy: "soft" },
}).result();
if (first.status !== "completed") throw new Error("Soft turn failed: " + first.error);
const second = await worker.ask({
  prompt: "Give a second possible angle in one sentence, asking for no tools.",
  budget: { tokens: 1, policy: "escalate" },
}).result();
if (second.status !== "completed") throw new Error("Escalation turn failed: " + second.error);
const control = await workflow.checkpoint({ stage: "budget-decision" });
if (!control.budgetDecisions.some(decision => decision.action === "narrow") || !control.directive) {
  throw new Error("No parent narrowing decision received");
}
const focused = await worker.ask({
  prompt: "Write a concise partial report with the RFC source link and limitations. " + control.directive,
  budget: { tokens: 24000, policy: "soft" },
}).result();
if (focused.status !== "completed") throw new Error("Partial turn failed: " + focused.error);
return { report: await workflow.artifacts.put("report.md", "# Partial report\\n\\n" + focused.text),
  scope: control.directive };
`;

let missionId: string | undefined;
try {
  await client.connect(transport);
  const code = name === "budget" ? budgetCode : await Bun.file("examples/deep-research.js").text();
  ({ missionId } = await call<{ missionId: string }>("workflow_start", {
    code,
    input: {
      question, model: "scout", rounds: name === "supervision" ? 2 : 1,
      researchBudget: { tokens: 100_000, policy: "soft" },
      synthesisBudget: { tokens: 100_000, policy: "soft" },
    },
  }));
  console.log(JSON.stringify({ experiment: name, missionId }));
  let after = 0;
  let queued = false;
  const completedBeforeSteering = new Set<string>();
  const events: MissionEvent[] = [];
  while (Date.now() < deadline) {
    const inspection = await call<Inspection>("workflow_inspect", { missionId, after });
    for (const event of inspection.events) {
      events.push(event);
      after = Math.max(after, event.seq);
      if (event.type.startsWith("turn/") || event.type.startsWith("budget/") || event.type === "checkpoint") {
        console.log(JSON.stringify(event));
      }
    }
    if (!queued && (inspection.status === "running" || inspection.status === "stopping")) {
      const escalation = events.find(x => x.type === "budget/escalation");
      const active = events.some(x => x.type === "turn/started" && !events.some(y =>
        y.type === "turn/finished" && y.turnId === x.turnId));
      if ((name === "budget" && escalation?.turnId) || (name === "supervision" && active)) {
        const directive = await call<{ status: string }>("workflow_steer", { missionId, text: revisedFocus });
        if (directive.status !== "queued") throw new Error("Mission directive was not queued");
        if (name === "budget") {
          const decision = await call<{ status: string }>("workflow_steer", {
            missionId,
            decision: { turnId: escalation?.turnId, action: "narrow" },
          });
          if (decision.status !== "queued") throw new Error("Budget decision was not queued");
        }
        for (const event of events) {
          if (event.type === "turn/finished" && event.turnId) completedBeforeSteering.add(event.turnId);
        }
        queued = true;
        console.log(JSON.stringify({ action: "parent-directive-queued", missionId }));
      }
    }
    if (inspection.hasMore) continue;
    if (inspection.status === "completed") {
      const report = inspection.artifacts.find(x => x.name === "report.md" || x.name === "deep-research.md");
      if (!report) throw new Error("Missing report");
      const result = await call<Record<string, unknown>>("workflow_artifact_get", { missionId, id: report.id });
      const reportText = typeof result.text === "string" ? result.text : JSON.stringify(result);
      if (!/If-None-Match/i.test(reportText) || !/rfc.?9110/i.test(reportText)) {
        throw new Error("Report does not discuss the requested RFC issue");
      }
      if (name === "supervision") {
        const sawRevisedScope = events.some(event => event.type === "checkpoint" &&
          JSON.stringify(event.state).includes(revisedFocus));
        const starters = events.filter(event => event.type === "turn/started").map(event => event.turnId);
        if (!sawRevisedScope || starters.length !== new Set(starters).size ||
            [...completedBeforeSteering].some(id => !events.some(event => event.turnId === id && event.type === "turn/finished"))) {
          throw new Error("Checkpoint did not apply parent feedback while preserving prior turn history");
        }
      }
      if (name === "budget" && !reportText.includes("Partial report")) {
        throw new Error("Budget decision did not yield a partial report");
      }
      if (name !== "execution" && !queued) throw new Error("Parent did not supervise the mission");
      if (name === "execution" && new Set(events.filter(e => e.type === "turn/started").map(e => e.agentId)).size !== 2) {
        throw new Error("The reference workflow did not start two researchers");
      }
      if (name === "budget" && !events.some(e => e.type === "budget/overrun" && e.budget?.policy === "soft")) {
        throw new Error("Missing soft budget overrun");
      }
      console.log(JSON.stringify({ status: inspection.status, output: inspection.output, report: result }));
      break;
    }
    if (inspection.status === "failed" || inspection.status === "interrupted") {
      throw new Error(inspection.error ?? inspection.status);
    }
    await Bun.sleep(200);
  }
  if (Date.now() >= deadline) throw new Error("Experiment timed out");
} catch (error) {
  if (missionId) await call("workflow_stop", { missionId }).catch(() => undefined);
  throw error;
} finally {
  await client.close();
}
