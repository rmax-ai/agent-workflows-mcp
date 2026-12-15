---
name: deep-research
description: Run the Agent Workflow Runner Deep Research workflow for questions that need independent sourced research, critical review, and a report the parent can steer.
---

# Deep Research

Read [examples/deep-research.js](../../examples/deep-research.js) from this repository and submit its full contents as `code`. The runtime evaluates the raw body of an async function with `workflow` as its argument. Use the same body across experiments and vary `input`.

## Start and monitor

Before a live run with a local Codex parent, run `bun run smoke:parent --configured` from the repository root to verify the configured MCP server and tool approvals.

Call `workflow_start` with `{code, input}`. The example builds that payload from the repository root.

```js
import { readFileSync } from "node:fs";

const code = readFileSync("examples/deep-research.js", "utf8");
const args = {
  code,
  input: {
    question: "What evidence supports managed aquifer recharge during drought?",
    rounds: 3,
    researchBudget: { tokens: 12000, policy: "escalate" },
    synthesisBudget: { tokens: 8000, policy: "soft" },
  },
};
```

Only `question` is required. `rounds` is a positive integer limiting research rounds and defaults to 3. `researchBudget` applies to each research and review turn and defaults to 12,000 tokens. `synthesisBudget` applies to each synthesis turn and defaults to 8,000 tokens. Budget overrides take positive integer `tokens` and an optional `policy` of `soft`, `hard`, or `escalate`, with `soft` as the default. The workflow uses the `scout` and `analyst` model aliases for the two sessions. Set `input.model` to an available model or alias to use it for both sessions.

Use the returned `missionId` to inspect progress and newly reported events. Start with `{"missionId":"mission-123"}`. Pass `nextAfter` as `after` on the next call and keep reading pages while `hasMore` is true.

```text
workflow_inspect {"missionId":"mission-123","after":12}
```

Watch research and review progress, failed tool events, and turn budget events. A soft overrun is reported while the turn continues. A hard overrun attempts interruption and depends on usage snapshots. An escalation event supplies a turn ID for a parent decision.

## Steer or stop

```text
workflow_steer {"missionId":"mission-123","text":"Focus on field studies from arid regions."}
workflow_steer {"missionId":"mission-123","turnId":"turn-4","text":"Check the study's comparison group."}
workflow_steer {"missionId":"mission-123","decision":{"turnId":"turn-4","action":"narrow"}}
workflow_stop {"missionId":"mission-123"}
```

A mission directive queues for the next checkpoint. Send it while workers are active so it can shape the next decision. A top-level `turnId` sends the text to that active turn and returns the backend's acknowledgment, which may be `accepted`, `inactive`, or `unsupported`. A budget decision uses the escalation's turn ID inside `decision` and can accompany a mission directive. Use `continue` to permit work under the current scope, `narrow` to limit coverage, or `stop` to end further worker turns and report available evidence. An escalation checkpoint waits up to 30 seconds. Include a directive with a narrowing decision to specify what to keep. `workflow_stop` interrupts the whole mission and may leave it without a final report.

## Read the report

Both workers research independently in the opening round and write notes to separate files under `notes/`. The `researcher-reviewer` session also reviews their structured evidence, and the `researcher-synthesizer` session synthesizes it. An insufficient review can supply a `nextFocus` for another round. Parent guidance takes precedence over that focus and over a sufficient review. Checkpoints after research, after review, and before publication apply queued guidance and budget decisions. Late guidance can trigger one replacement synthesis and further research within the round limit.

Wait for the mission's terminal output and fetch its `report` ID. The synthesis worker writes `artifacts/report.md` before the publication checkpoint. The workflow uses the terminal `report` field to identify the accepted artifact.

```text
workflow_artifact_get {"missionId":"mission-123","id":"report-id-from-terminal-output"}
```

Read the report alongside the terminal `status`, `rounds`, and `issues`. Failed, interrupted, or malformed turns contribute no usable output. The workflow retains valid findings from other turns, with source references and uncertainty. If a synthesis draft fails validation or becomes stale without a valid replacement, the workflow writes a fallback report from the collected evidence. A `partial` report identifies limits on its coverage. An `insufficient-evidence` report records the gaps when no sourced findings survived.

## Adapt the workflow

Keep both agent handles for the whole mission and start their initial asks with `Promise.all` before sharing either worker's findings. Keep the structured review and use parent controls before deciding whether to research again, synthesize, or publish. Validate terminal outcomes and preserve good notes if a later turn fails. Use the SDK in [src/contract.ts](../../src/contract.ts) when editing the body.

Check the body from the repository root.

```sh
node -e 'new (Object.getPrototypeOf(async function () {}).constructor)("workflow", require("fs").readFileSync("examples/deep-research.js", "utf8"))'
```
