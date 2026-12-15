import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { z as scopedZod } from "zod/v4";
import { createArtifacts, listArtifacts } from "./artifacts";
import type {
  AskInput, Json, MissionCommand, MissionMessage, RuntimeEvent, TurnResult, Usage,
} from "./contract";
import { loadMissionPolicy, type MissionPolicy } from "./mission-policy";

type Terminal = Extract<MissionMessage, { kind: "terminal" }>;
type Reply = Extract<MissionMessage, { kind: "reply" }>["status"];
type SteeringCommand = Extract<MissionCommand, { requestId: string }>;
type MissionChild = Bun.Subprocess<"ignore", "ignore", "inherit">;
type TurnSnapshot = {
  turnId: string;
  agentId?: string;
  status: "queued" | "running" | TurnResult["status"];
  usage: Usage | null;
  budget?: AskInput["budget"];
  result?: TurnResult;
};

const eventPageSize = 100;
const stopGraceMs = 2_500;
const stopPollMs = 200;
const replyTimeoutMs = 31_000;
const configuredPolicy = process.env.WORKFLOW_MISSION_POLICY;
const missionPolicy = configuredPolicy === undefined
  ? undefined
  : loadMissionPolicy(configuredPolicy, process.env.WORKFLOW_WORKSPACE_ROOT);
const runner = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./runner.ts" : "./runner.js", import.meta.url));

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function killGroup(child: MissionChild) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      console.error("Mission process group cleanup:", error);
    }
    // A very early stop can race process group creation.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

class Mission {
  private readonly child: MissionChild;
  private readonly done: Promise<void>;
  private readonly events: Array<RuntimeEvent & { seq: number }> = [];
  private readonly turns = new Map<string, TurnSnapshot>();
  private readonly replies = new Map<string, (status: Reply) => void>();
  private terminal?: Terminal;
  private stopping = false;
  private disconnected = false;
  private killTimer?: ReturnType<typeof setTimeout>;
  private deadlineTimer?: ReturnType<typeof setTimeout>;
  private stopPollTimer?: ReturnType<typeof setTimeout>;
  private stopReason?: string;
  private failure?: string;

  constructor(
    readonly id: string, readonly workspace: string, code: string, input: Record<string, Json>,
    policy?: MissionPolicy, persist?: boolean,
  ) {
    const drained = Promise.withResolvers<void>();
    this.child = Bun.spawn({
      cmd: [process.execPath, runner],
      cwd: workspace,
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
      ipc: (message: MissionMessage) => this.receive(message),
      onDisconnect: () => {
        this.disconnected = true;
        drained.resolve();
        this.scheduleKill();
      },
    });
    this.done = this.child.exited.then(async code => {
      clearTimeout(this.killTimer);
      // The runner may have exited without having closed its App Server.
      killGroup(this.child);
      await drained.promise;
      if (!this.terminal) {
        this.complete({
          kind: "terminal",
          status: this.stopping ? "interrupted" : "failed",
          error: this.failure ??
            (this.stopping ? "Mission process stopped before reporting completion" :
              `Mission process exited unexpectedly (${this.child.signalCode ?? code})`),
        });
      }
      clearTimeout(this.killTimer);
      if (policy && this.terminal) {
        await policy.recordResult(this.id, this.terminal.status).catch(error => {
          console.error("Mission terminal receipt:", error);
        });
      }
    });
    if (!this.send({ kind: "start", id, code, input, ...(persist === undefined ? {} : { persist }) })) {
      this.scheduleKill();
    }
    if (policy) {
      this.deadlineTimer = setTimeout(() => { void this.stop("Workflow deadline exceeded"); }, policy.timeoutMs);
      this.scheduleStopPoll(policy);
    }
  }

  get status() {
    return this.terminal?.status ?? (this.stopping ? "stopping" : "running");
  }

  private send(command: MissionCommand) {
    if (this.disconnected) return false;
    try {
      this.child.send(command);
      return true;
    } catch (error) {
      this.failure ??= errorText(error);
      return false;
    }
  }

  private scheduleKill() {
    this.killTimer ??= setTimeout(() => killGroup(this.child), stopGraceMs);
  }

  private scheduleStopPoll(policy: MissionPolicy) {
    this.stopPollTimer = setTimeout(async () => {
      let reason: string | undefined;
      try {
        if (await policy.stopRequested()) reason = "Mission cancelled by .swarm-stop";
      } catch (error) {
        reason = `Cannot check .swarm-stop: ${errorText(error)}`;
      }
      if (this.terminal || this.stopping) return;
      if (reason) void this.stop(reason);
      else this.scheduleStopPoll(policy);
    }, stopPollMs);
  }

  private clearScopedTimers() {
    clearTimeout(this.deadlineTimer);
    clearTimeout(this.stopPollTimer);
  }

  private receive(message: MissionMessage) {
    if (this.terminal) return;
    switch (message.kind) {
      case "event":
        this.record(message.event);
        break;
      case "reply":
        this.replies.get(message.requestId)?.(message.status);
        break;
      case "terminal":
        this.complete(message);
        this.scheduleKill();
        if (!this.disconnected) this.child.disconnect();
        break;
    }
  }

  private complete(terminal: Terminal) {
    this.clearScopedTimers();
    if (this.stopReason) terminal = { kind: "terminal", status: "interrupted", error: this.stopReason };
    this.terminal = terminal;
    for (const resolve of this.replies.values()) resolve("inactive");
    for (const turn of this.turns.values()) {
      if (turn.status !== "running" && turn.status !== "queued") continue;
      const status = terminal.status === "interrupted" ? "interrupted" : "failed";
      const result: TurnResult = {
        status, text: "", output: null, usage: turn.usage, error: terminal.error,
      };
      this.record({ type: "turn/finished", turnId: turn.turnId, agentId: turn.agentId, status, result });
    }
  }

  private record(event: RuntimeEvent) {
    this.events.push({ ...event, seq: this.events.length + 1 });
    const { turnId, agentId } = event;
    if (turnId === undefined) return;
    const turn = this.turns.get(turnId) ?? { turnId, agentId, status: "running", usage: null };
    switch (event.type) {
      case "turn/queued":
        this.turns.set(turnId, { ...turn, status: "queued", budget: event.budget as AskInput["budget"] });
        break;
      case "turn/started":
        this.turns.set(turnId, { ...turn, status: "running" });
        break;
      case "usage":
        this.turns.set(turnId, { ...turn, usage: event.usage as Usage });
        break;
      case "budget/overrun":
      case "budget/escalation": {
        const budget = event.budget as AskInput["budget"];
        this.turns.set(turnId, { ...turn, budget });
        break;
      }
      case "turn/finished": {
        const result = event.result as TurnResult;
        this.turns.set(turnId, { ...turn, status: result.status, result, usage: result.usage ?? turn.usage });
        break;
      }
    }
  }

  async inspect(after: number) {
    // Sample terminal state before reading artifacts so a concurrent completion
    // cannot pair a completed response with a pre-publication artifact list.
    const status = this.status;
    const terminal = this.terminal;
    const turns = [...this.turns.values()];
    let usage: Usage | null = null;
    for (const turn of turns) {
      if (!turn.usage) continue;
      usage ??= { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      usage.inputTokens += turn.usage.inputTokens;
      usage.outputTokens += turn.usage.outputTokens;
      usage.totalTokens += turn.usage.totalTokens;
    }
    const events = this.events.slice(after, after + eventPageSize);
    const nextAfter = events.at(-1)?.seq ?? after;
    return {
      status,
      events,
      nextAfter,
      hasMore: nextAfter < this.events.length,
      turns,
      usage,
      artifacts: await listArtifacts(this.workspace, this.id),
      output: terminal?.output,
      error: terminal?.error,
    };
  }

  steer(command: SteeringCommand): Promise<Reply> {
    if (this.terminal || this.stopping || this.disconnected) return Promise.resolve("inactive");
    return new Promise((resolve, reject) => {
      const finish = (status: Reply) => {
        clearTimeout(timer);
        this.replies.delete(command.requestId);
        resolve(status);
      };
      const timer = setTimeout(() => {
        this.replies.delete(command.requestId);
        reject(new Error("Mission did not acknowledge steering before the deadline"));
      }, replyTimeoutMs);
      this.replies.set(command.requestId, finish);
      if (!this.send(command)) finish("inactive");
    });
  }

  async stop(reason?: string) {
    if (!this.terminal && !this.stopping) {
      this.stopping = true;
      this.stopReason = reason;
      this.clearScopedTimers();
      this.send({ kind: "stop" });
      this.scheduleKill();
    }
    await this.done;
    return this.status;
  }
}

const missions = new Map<string, Mission>();
const server = new McpServer({ name: "agent-workflow-runner", version: "0.1.0" });
const transport = new StdioServerTransport();
let shutdown: Promise<void> | undefined;

function disconnect() {
  shutdown ??= Promise.resolve().then(async () => {
    await Promise.all([server.close(), ...Array.from(missions.values(), mission => mission.stop())]);
  }).catch(error => { console.error("MCP shutdown:", error); });
}

function missionFor(id: string) {
  const mission = missions.get(id);
  if (!mission) throw new Error(`Unknown mission: ${id}`);
  return mission;
}

function json(result: object, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError };
}

async function reply(handler: () => object | Promise<object>) {
  try {
    return json(await handler());
  } catch (error) {
    return json({ error: errorText(error) }, true);
  }
}

const id = z.string().min(1);
const nonBlank = z.string().refine(value => value.trim().length > 0, "Expected nonempty text");
const decision = z.object({ turnId: nonBlank, action: z.enum(["continue", "narrow", "stop"]) }).strict();

function assertCanStart() {
  if (shutdown) throw new Error("MCP server is shutting down");
  if (process.platform === "win32") throw new Error("Missions require POSIX process groups");
}

function launch(
  missionId: string, workspace: string, code: string, input: Record<string, unknown>,
  policy?: MissionPolicy, persist?: boolean,
) {
  assertCanStart();
  const mission = new Mission(missionId, workspace, code, input as Record<string, Json>, policy, persist);
  missions.set(missionId, mission);
  return { missionId, status: mission.status };
}

if (missionPolicy) {
  const policy = missionPolicy;
  server.registerTool("workflow_start", {
    description: "Start the named workflow configured for this Agent Swarm mission.",
    inputSchema: scopedZod.strictObject({
      name: scopedZod.literal(policy.name),
      // Preserve the decoded JSON verbatim for Ajv, including keys Zod records omit.
      input: scopedZod.unknown().refine(
        (value): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value),
        "Expected a JSON object",
      ).meta({ type: "object" }),
    }),
  }, ({ input }) => reply(async () => {
    assertCanStart();
    const missionId = randomUUID();
    const code = await policy.prepare(missionId, input as Record<string, unknown>);
    try {
      return launch(missionId, policy.workspace, code, input as Record<string, unknown>, policy);
    } catch (error) {
      throw new Error(`Mission launch failed after claiming the workspace: ${errorText(error)}`);
    }
  }));
} else {
  const workspaceRoot = resolve(process.env.WORKFLOW_WORKSPACE_ROOT ||
    join(homedir(), ".local", "state", "agent-workflow-runner", "missions"));
  server.registerTool("workflow_start", {
    description: "Start a trusted local JavaScript workflow in its own mission process.",
    inputSchema: {
      code: z.string(),
      input: z.record(z.unknown()),
      persist: z.boolean().optional().describe("Save this mission's worker threads in Codex. Defaults to false."),
    },
  }, ({ code, input, persist }) => reply(async () => {
    assertCanStart();
    const missionId = randomUUID();
    await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
    const workspace = await mkdtemp(join(workspaceRoot, `${missionId}-`));
    await Promise.all(["notes", "data", "artifacts"].map(name => mkdir(join(workspace, name), { mode: 0o700 })));
    return launch(missionId, workspace, code, input, undefined, persist);
  }));
}

server.registerTool("workflow_inspect", {
  description: "Inspect mission state and events after the exclusive sequence cursor.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { missionId: id, after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() },
}, ({ missionId, after = 0 }) => reply(() => missionFor(missionId).inspect(after)));

server.registerTool("workflow_steer", {
  description: "Queue a mission directive or budget decision, or await native turn steering acknowledgment.",
  inputSchema: { missionId: id, text: nonBlank.optional(), turnId: nonBlank.optional(), decision: decision.optional() },
}, ({ missionId, text, turnId, decision }) => reply(async () => {
  const mission = missionFor(missionId);
  const requestId = randomUUID();
  if (turnId !== undefined) {
    if (text === undefined || decision !== undefined) throw new Error("Targeted steering requires text alone with turnId");
    return { status: await mission.steer({ kind: "steer", requestId, turnId, text }) };
  }
  if (text === undefined && decision === undefined) throw new Error("Provide text or a budget decision");
  return { status: await mission.steer({ kind: "directive", requestId, text, decision }) };
}));

server.registerTool("workflow_stop", {
  description: "Interrupt a mission and stop its process without removing artifacts.",
  inputSchema: { missionId: id },
}, ({ missionId }) => reply(async () => ({ status: await missionFor(missionId).stop() })));

server.registerTool("workflow_artifact_get", {
  description: "Read a mission artifact as UTF-8 text or base64-encoded bytes.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { missionId: id, id },
}, ({ missionId, id }) => reply(async () => {
  const mission = missionFor(missionId);
  const bytes = await createArtifacts(mission.workspace, mission.id).get(id);
  try {
    return { id, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { id, base64: Buffer.from(bytes).toString("base64") };
  }
}));

transport.onclose = disconnect;
process.stdin.once("end", disconnect);
process.stdin.once("close", disconnect);
process.stdin.once("error", disconnect);
process.stdout.once("error", disconnect);
process.once("SIGTERM", disconnect);
process.once("SIGINT", disconnect);
await server.connect(transport);
