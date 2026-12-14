# Codex Swarm MCP

Swarm runs trusted local JavaScript workflows through a Bun stdio MCP server. Each mission runs in its own process and can coordinate multiple Codex workers.

## Run locally

Requires the Bun version in `package.json`, a POSIX host with process groups (Linux or macOS), and an authenticated Codex CLI for workflows that ask agents to work.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

From the source checkout, run `bun src/server.ts`. After building, run `bun dist/server.js`. Keep the corresponding `runner.ts` or `runner.js` beside the server entry point. The MCP client owns the server process and talks to it over stdin and stdout.

Example Codex MCP configuration:

```toml
[mcp_servers.swarm]
command = "/absolute/path/to/bun"
args = ["/absolute/path/to/codex-swarm-mcp/dist/server.js"]

[mcp_servers.swarm.env]
SWARM_WORKSPACE_ROOT = "/absolute/path/to/private/missions"
```

| Environment variable | Purpose |
| --- | --- |
| `SWARM_WORKSPACE_ROOT` | Parent directory for private mission workspaces. Defaults to `~/.local/state/codex-swarm-mcp/missions`. Each workspace contains `notes/`, `data/`, and `artifacts/`. |
| `SWARM_CODEX_BIN` | Codex CLI executable, default `codex` on PATH. The backend starts `codex app-server --listen stdio://` on the first agent turn. Codex App Server ships with the OpenAI Codex CLI. [Codex App Server source](https://github.com/openai/codex/tree/main/codex-rs/app-server) |
| `SWARM_CODEX_PROXY` | Set to `1` to invoke `codex app-server proxy`. The mission owns the proxy child, and the proxy's upstream server has its own lifecycle. |
| `SWARM_SCOUT_MODEL`, `SWARM_ANALYST_MODEL` | Resolve the workflow aliases `scout` and `analyst` to model names. An unset alias uses the Codex default. Other names pass through to Codex. |

The workflow runs as the local user and can use Bun APIs, the filesystem, and inherited credentials. Submit code you trust to run with that access. Codex agent threads separately request `workspace-write` and `approvalPolicy: "never"`. Workflow stdout is discarded and stderr goes to the MCP client's diagnostic stream. Mission status and event history live in the current server process. Workspace files survive mission stop and MCP disconnect.

## MCP tools

Successful calls return JSON in a text content item. Tool errors include a JSON error message.

| Tool | Arguments and result |
| --- | --- |
| `swarm_start` | `{code, input}` starts a mission and returns `{swarmId, status}` immediately after launching the runner. `code` is a JavaScript async function body with `swarm` as its sole argument. `input` is a JSON object exposed read-only as `swarm.input`. Return a JSON-serializable workflow result. |
| `swarm_inspect` | `{swarmId, after?}` returns status, events, turn summaries, aggregate usage, artifact references, and terminal output or error when present. The first event has sequence `1`. Poll with the last sequence you received as the exclusive `after` cursor and keep the cursor when no new events arrive. Turn summaries and usage always cover the whole mission. |
| `swarm_steer` | `{swarmId, text}` queues a directive. `{swarmId, decision: {turnId, action}}` queues a budget decision for a pending escalation. `action` is `continue`, `narrow`, or `stop`. You can include a directive with a decision. A queue operation returns `queued` or `inactive`. `{swarmId, turnId, text}` waits for native turn steering and returns `accepted`, `inactive`, or `unsupported`. |
| `swarm_stop` | `{swarmId}` requests interruption and waits for process exit. A blocked runner and local descendants are killed when the grace period expires. Stopped missions remain inspectable. |
| `swarm_artifact_get` | `{swarmId, id}` returns `{id, text}` for UTF-8 data or `{id, base64}` for binary data. Use the artifact ID from inspection or the workflow output. |

Status is `running`, `stopping`, `completed`, `failed`, or `interrupted`. An ordinary checkpoint takes the next already queued directive. An escalation checkpoint waits for outstanding decisions for up to 30 seconds. A directive arriving after that checkpoint begins is available at a subsequent checkpoint.

A mission uses one local Codex App Server process when running directly, with a persistent session per agent. Independent agents can work concurrently. Turns for the same agent run in order. `turn.events()` streams events from the beginning of that turn and `turn.result()` resolves with its status, text, validated structured output when requested, and usage. App Server RPCs have a 30-second timeout. Server requests for interactive assistance are unsupported. Native steering depends on the active turn and the App Server version.

Usage is the latest reported token snapshot per turn, summed across mission turns. A turn can report `null` usage and contributes zero to the aggregate until Codex supplies counts. Snapshot timing makes budgets best-effort. Soft budgets emit overruns and continue. Hard budgets attempt interruption at the threshold. Escalation budgets emit an escalation for a parent decision. Workflow code interprets `narrow` and `continue` at a checkpoint. A `stop` decision also asks the runtime to interrupt the affected turn if it is still active.

## Experiments

Use local files or paste a small source packet into `input` so these experiments can run without depending on external research services.

### 1. Parallel research with a report artifact

Submit this function body as `code` with `input` such as `{"question":"Which changes would reduce onboarding friction?","sources":["Source A: users abandoned long setup forms.","Source B: users needed examples before choosing settings."]}`.

```js
const sources = JSON.stringify(swarm.input.sources);
const question = swarm.input.question;
const tracks = ["findings", "limitations"];
const turns = tracks.map(id => swarm.agent({
  id,
  model: "scout",
  instructions: "Use the supplied sources and identify the basis for each claim.",
}).ask({ prompt: `Investigate ${id} for "${question}" using ${sources}` }));

const results = await Promise.all(turns.map(turn => turn.result()));
const report = results.map((result, index) =>
  `## ${tracks[index]} (${result.status})\n\n${result.text || result.error || "No response"}`
).join("\n\n");
const artifactId = await swarm.artifacts.put("report.md", report);
return { artifactId };
```

Poll inspection from `after: 0` and verify that the two turns can report progress independently. Read `report.md` through `swarm_artifact_get` when the mission completes.

### 2. Feedback and review

Adapt the first workflow to create each agent once and keep its handle. After launching the first asks, send `swarm_steer` with a directive such as `"Focus on changes a one-person team can ship."` While waiting for the initial results, poll inspection for `turn/started`. If both turns finish before you can send feedback, add an explicit delay before the workflow calls `swarm.checkpoint({phase: "first-draft"})`.

Pass the checkpoint's `directive` into a follow-up ask alongside the initial findings. Send the revised findings to a separate reviewer agent and use its response to decide whether to ask for a further round before writing the report. Compare the original and revised turns in inspection. In a separate run, send `{swarmId, turnId, text}` while that turn is active and record the native acknowledgment.

### 3. Budget overrun and escalation

Start two independent asks with a prompt long enough to cross a small test limit. Use `budget: {tokens: 1, policy: "soft"}` for one and `budget: {tokens: 1, policy: "escalate"}` for the other. After receiving their results, call `swarm.checkpoint({phase: "budget-review"})` and inspect the event stream for each turn's `budget/overrun` and the escalated turn's `budget/escalation`. During the escalation checkpoint, send `decision: {turnId, action: "narrow"}` for that turn. Use the returned decision to choose a shorter follow-up and write a partial report under `artifacts/`. Retrieve it by ID. Test `policy: "hard"` separately and check the resulting interruption and usage. The checkpoint deadline and the arrival of usage snapshots can affect the outcome.
