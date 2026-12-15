# Agent Workflow Runner

Agent Workflow Runner runs trusted local JavaScript workflows through a Bun stdio MCP server. Each mission runs in its own process and can coordinate multiple Codex workers.

## Run locally

Requires the Bun version in `package.json`, a POSIX host with process groups (Linux or macOS), and an authenticated Codex CLI for workflows that ask agents to work.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

From the source checkout, run `bun src/server.ts`. After building, run `bun dist/server.js`. Keep the corresponding `runner.ts` or `runner.js` beside the server entry point. The MCP client owns the server process and talks to it over stdin and stdout.

Add the server to your Codex MCP configuration.

```toml
[mcp_servers.agent_workflows]
command = "/absolute/path/to/bun"
args = ["/absolute/path/to/checkout/dist/server.js"]

[mcp_servers.agent_workflows.env]
WORKFLOW_WORKSPACE_ROOT = "/absolute/path/to/private/missions"
```

For a non-interactive parent, explicitly approve the tools it will use from this trusted local server. A parent submitting and fetching reports can allow `workflow_start`, `workflow_inspect`, and `workflow_artifact_get` using `enabled_tools` and `default_tools_approval_mode = "approve"` on this server. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp)

When upgrading an existing integration, move its Bun server settings and approvals under `[mcp_servers.agent_workflows]`. Update tool calls and allowlists to the `workflow_*` names, use `missionId` in MCP payloads, and use `workflow` in submitted JavaScript. Use the `WORKFLOW_` prefix for every environment variable listed below.

Set `WORKFLOW_WORKSPACE_ROOT` to your previous workspace directory if you want new missions stored alongside existing files. Inspect existing files directly on disk. A restarted MCP server can inspect only missions started in its current process. To save new worker conversations in Codex, pass `persist: true` to `workflow_start`.

| Environment variable | Purpose |
| --- | --- |
| `WORKFLOW_MISSION_POLICY` | Set to enable the Agent Swarm mode and configure its one named workflow. Leave unset for trusted inline mode. |
| `WORKFLOW_WORKSPACE_ROOT` | In inline mode, the parent directory for private mission workspaces. Defaults to `~/.local/state/agent-workflow-runner/missions`. In Agent Swarm mode, the absolute path to the private workspace assigned to one Swarm mission. |
| `WORKFLOW_CODEX_BIN` | Codex CLI executable, default `codex` on PATH. The backend starts `codex app-server --listen stdio://` on the first agent turn. Codex App Server ships with the OpenAI Codex CLI. [Codex App Server source](https://github.com/openai/codex/tree/main/codex-rs/app-server) |
| `WORKFLOW_CODEX_PROXY` | Set to `1` to invoke `codex app-server proxy`. The mission owns the proxy child, and the proxy's upstream server has its own lifecycle. |
| `WORKFLOW_SCOUT_MODEL`, `WORKFLOW_ANALYST_MODEL` | Resolve the workflow aliases `scout` and `analyst` to model names. An unset alias uses the Codex default. Other names pass through to Codex. |

The workflow runs as the local user and can use Bun APIs, the filesystem, and inherited credentials. Submit code you trust to run with that access. Codex agent threads separately request `workspace-write` and `approvalPolicy: "never"`. Workflow stdout is discarded and stderr goes to the MCP client's diagnostic stream. Mission status and event history live in the current server process. Workspace files survive mission stop and MCP disconnect.

## Agent Swarm mission mode

Provision an exclusive workspace directory for one Swarm mission, owned by the runner user with permissions such as `0700`. Set `WORKFLOW_WORKSPACE_ROOT` to that directory. The runner uses it as the working directory and prepares `notes/`, `data/`, and `artifacts/` inside it. Keep the workspace path and its lifecycle files intact while the mission is being reconciled.

Set `WORKFLOW_MISSION_POLICY` to a JSON object with exactly these five fields.

| Field | Value |
| --- | --- |
| `name` | Nonblank workflow name, matched exactly by `workflow_start`. |
| `codePath` | Absolute path to a regular UTF-8 file containing the JavaScript async function body. |
| `sha256` | SHA-256 digest of the script's exact bytes, written as 64 hexadecimal digits. |
| `inputSchema` | JSON Schema for the input object, validated with Ajv. |
| `timeoutMs` | Launch-to-cancellation interval in milliseconds, an integer from 1 to 2,147,483,647. |

Call `workflow_start` with `{name, input}`. The server validates the input and hashes the script before launching. The runner executes the body from the verified bytes. Use trusted workflow code in this mode as well.

The server creates `.workflow-launch.json` exclusively with `{missionId}` before spawning the runner. The claim stays in place after completion and across reconnects. A client on the launching connection can use the other four tools with that mission ID. After process cleanup, the server atomically publishes `.workflow-result.json` with `{missionId, status}`, where status is `completed`, `failed`, or `interrupted`. Treat a claim without a matching terminal receipt as an unknown outcome and keep the workspace fenced from further launches.

Creating `.swarm-stop` in the workspace blocks a pending launch and requests interruption of an active mission. The server polls for the marker about every 200 ms. The policy deadline, MCP stop, and connection shutdown use the same process cleanup path. A blocked runner gets the normal stop grace period before its process group is killed. Artifacts remain in the workspace.

## MCP tools

Successful calls return JSON in a text content item. Tool errors include a diagnostic message.

| Tool | Arguments and result |
| --- | --- |
| `workflow_start` | Starts a mission and returns `{missionId, status}` immediately after launching the runner. Inline mode takes `{code, input, persist?}`, where `code` is a JavaScript async function body with `workflow` as its sole argument. Agent Swarm mode takes `{name, input}`. Inline callers can set `persist: true` to save worker threads in Codex. Agent Swarm mode uses ephemeral threads. Both modes expose the JSON object `input` read-only as `workflow.input`. Return a JSON-serializable workflow result. |
| `workflow_inspect` | `{missionId, after?}` returns status, events, turn summaries, aggregate usage, artifact references, and terminal output or error when present. The first event has sequence `1`. Poll with `nextAfter` as the exclusive `after` cursor. Drain pages while `hasMore` is true. Turn summaries and usage always cover the whole mission. |
| `workflow_steer` | `{missionId, text}` queues a directive. `{missionId, decision: {turnId, action}}` queues a budget decision for a pending escalation. `action` is `continue`, `narrow`, or `stop`. You can include a directive with a decision. A queue operation returns `queued` or `inactive`. `{missionId, turnId, text}` waits for native turn steering and returns `accepted`, `inactive`, or `unsupported`. |
| `workflow_stop` | `{missionId}` requests interruption and waits for process exit. A blocked runner and local descendants are killed when the grace period expires. Stopped missions remain inspectable. |
| `workflow_artifact_get` | `{missionId, id}` returns `{id, text}` for UTF-8 data or `{id, base64}` for binary data. Use the artifact ID from inspection or the workflow output. |

Status is `running`, `stopping`, `completed`, `failed`, or `interrupted`. An ordinary checkpoint takes the next already queued directive. An escalation checkpoint waits for outstanding decisions for up to 30 seconds. A directive queued while an escalation checkpoint waits can accompany the budget decision.

A mission uses one local Codex App Server process when running directly. Each agent reuses one thread for all its turns in the mission, including when that thread is ephemeral. Independent agents can work concurrently. Turns for the same agent run in order. `turn.events()` streams events from the beginning of that turn and `turn.result()` resolves with its status, text, validated structured output when requested, usage, and tool failures when the backend reports them. Required App Server RPCs have a 30-second timeout. Server requests for interactive assistance are unsupported. Native steering depends on the active turn and the App Server version. [Codex App Server protocol](https://learn.chatgpt.com/docs/app-server)

Worker threads are ephemeral by default. In either mode, workers use the mission workspace and artifacts are stored on disk. With `persist: true`, the runner gives each worker thread a short title based on the initial `input.title`, `input.question`, or first prompt, followed by the first eight characters of the mission ID and the agent ID. It moves the saved threads to the native **Agent Workflows** sidebar section on clients that support thread sections. The runner reuses an existing section and coordinates initial creation with other runners through a file lock in the server's Codex home. Title and section updates are best-effort. Older App Servers can still run workers if they lack either capability.

Usage is the latest reported token snapshot per turn, summed across mission turns. A turn reports `null` until Codex supplies counts. Aggregate usage is `null` until a turn has reported a snapshot. Snapshot timing makes budgets best-effort. Soft budgets emit overruns and continue. Hard budgets attempt interruption at the threshold. Escalation budgets emit an escalation for a parent decision. Workflow code interprets `narrow` and `continue` at a checkpoint. A `stop` decision also asks the runtime to interrupt the affected turn if it is still active.

## Deep Research and live experiments

The canonical workflow starts two independent researchers, checks their evidence, and follows up using the review and any parent guidance. Submit the workflow body with `{question}` and read the returned `report` artifact ID. The parent skill documents inputs, checkpoints, and budget decisions. [Workflow](examples/deep-research.js) · [Parent skill](skills/deep-research/SKILL.md)

The SDK's file methods operate on the mission's `artifacts/` directory. `put(name, data)` writes UTF-8 text or bytes. `id(name)` validates an existing file and returns its mission-scoped reference. `get(id)` reads bytes by reference.

Use an authenticated local Codex CLI to run the repeatable experiments from the repository root. Set `WORKFLOW_EXPERIMENT_ENTRYPOINT=dist/server.js` to exercise the built MCP server.

```sh
bun scripts/experiments.ts execution
bun scripts/experiments.ts supervision
bun scripts/experiments.ts budget
```

- **Execution** starts two agents, polls progress, and retrieves the canonical workflow's report by ID.
- **Supervision** queues a narrower focus during active research, checks that the next research cycle uses it, and retrieves the revised report.
- **Budget** compares a one-token soft limit and a one-token escalation limit, requests narrower coverage, and retrieves a cited partial report.

Run the parent smoke check before starting a live experiment.

```sh
bun run smoke:parent
```

This launches an authenticated Codex parent and a local MCP server, then verifies a start, completed inspection, and matching artifact fetch. The parent uses model inference and the fixture starts zero worker turns. By default the command uses a temporary mission workspace and approval overrides scoped to this invocation. Run `bun run smoke:parent --configured` to test your `mcp_servers.agent_workflows` entry and its approval settings. That mode uses the configured mission storage.

Hard interruption and process shutdown also have deterministic contract tests.
