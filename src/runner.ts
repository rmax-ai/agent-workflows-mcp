import { createCodexBackend } from "./codex";
import type { Json, MissionCommand, MissionMessage, Workflow } from "./contract";
import { createRuntime } from "./runtime";

type Terminal = Extract<MissionMessage, { kind: "terminal" }>;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
  new (argument: string, body: string) => (workflow: Workflow) => Promise<unknown>;

let runtime: ReturnType<typeof createRuntime> | undefined;
let backend: ReturnType<typeof createCodexBackend> | undefined;
let terminal: Promise<void> | undefined;
let stopping = false;

function send(message: MissionMessage) {
  if (process.connected) process.send?.(message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finish(result: Terminal): Promise<void> {
  return terminal ??= Promise.resolve().then(async () => {
    try {
      if (result.status !== "completed") await runtime?.stop();
      await runtime?.settle();
      // Runtime cleanup is bounded. Wait for the backend's own kill fallback as well.
      await backend?.close();
    } catch (error) {
      result = { kind: "terminal", status: "failed", error: errorText(error) };
    }
    if (!process.connected) process.exit(0);
    if (stopping) result = { kind: "terminal", status: "interrupted" };
    send(result);
    // The parent disconnects after receiving the terminal message.
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}

async function start(command: Extract<MissionCommand, { kind: "start" }>) {
  try {
    backend = createCodexBackend(command.id, command.input, command.persist);
    runtime = createRuntime({
      id: command.id,
      workspace: process.cwd(),
      input: command.input,
      backend,
      emit: event => send({ kind: "event", event }),
    });
    const value = await new AsyncFunction("workflow", command.code)(runtime.workflow);
    if (terminal) return;
    const serialized = value === undefined ? "null" : JSON.stringify(value);
    if (serialized === undefined) throw new TypeError("Workflow output must be JSON serializable");
    await finish({ kind: "terminal", status: "completed", output: JSON.parse(serialized) as Json });
  } catch (error) {
    await finish({ kind: "terminal", status: "failed", error: errorText(error) });
  }
}

function stop() {
  stopping = true;
  // A stop can arrive while a successful workflow is still settling outstanding turns.
  void runtime?.stop();
  return finish({ kind: "terminal", status: "interrupted" });
}

async function receive(command: MissionCommand) {
  switch (command.kind) {
    case "start":
      if (!runtime && !terminal) await start(command);
      break;
    case "stop":
      await stop();
      break;
    case "directive": {
      let status: "queued" | "inactive" = "inactive";
      if (runtime && !terminal && (!command.decision || runtime.queueDecision(command.decision))) {
        if (command.text !== undefined) runtime.queueDirective(command.text);
        status = "queued";
      }
      send({ kind: "reply", requestId: command.requestId, status });
      break;
    }
    case "steer": {
      const status = runtime && !stopping ? await runtime.steer(command.turnId, command.text) : "inactive";
      send({ kind: "reply", requestId: command.requestId, status });
      break;
    }
  }
}

if (!process.connected) throw new Error("The mission runner requires a parent IPC channel");
process.on("message", (command: MissionCommand) => {
  void receive(command).catch(error => finish({ kind: "terminal", status: "failed", error: errorText(error) }));
});
process.once("disconnect", () => { void stop().then(() => process.exit(0)); });
process.once("SIGTERM", () => { void stop(); });
process.once("SIGINT", () => { void stop(); });
