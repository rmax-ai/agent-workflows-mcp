import Ajv from "ajv";
import { createArtifacts } from "./artifacts";
import type {
  AgentConfig, AskInput, Backend, BackendSession, BackendTurn, BudgetDecision, Control, Json,
  RuntimeEvent, Steering, Turn, TurnResult, Usage, Workflow,
} from "./contract";

type RuntimeOptions = {
  id: string;
  workspace: string;
  input: Record<string, Json>;
  backend: Backend;
  emit: (event: RuntimeEvent) => void;
};

const checkpointWindowMs = 30_000;
const cleanupWindowMs = 250;

function requireText(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be a nonempty string`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function frozenJson(value: unknown, ancestors = new Set<object>()): Json {
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
  if ((!Array.isArray(value) && !isRecord(value)) || ancestors.has(value)) {
    throw new TypeError("Expected finite, acyclic JSON data");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const copy = Array.from(value, item => frozenJson(item, ancestors));
      Object.freeze(copy);
      return copy;
    }
    const copy = Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, frozenJson(item, ancestors),
    ]));
    return Object.freeze(copy);
  } finally {
    ancestors.delete(value);
  }
}

function normalizeAsk(input: AskInput): AskInput {
  if (!isRecord(input)) throw new TypeError("Ask input must be an object");
  requireText(input.prompt, "Prompt");
  const ask: AskInput = { prompt: input.prompt };
  if (input.budget !== undefined) {
    if (!isRecord(input.budget)) throw new TypeError("Budget must be an object");
    const { tokens, policy = "soft" } = input.budget;
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0 ||
        (policy !== "soft" && policy !== "hard" && policy !== "escalate")) {
      throw new TypeError("Budget requires a positive integer token limit and a valid policy");
    }
    ask.budget = Object.freeze({ tokens, policy });
  }
  if (input.outputSchema !== undefined) {
    if (!isRecord(input.outputSchema)) throw new TypeError("Output schema must be an object");
    ask.outputSchema = frozenJson(input.outputSchema) as Record<string, Json>;
  }
  return Object.freeze(ask);
}

async function bounded(wait: Promise<unknown>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      wait,
      new Promise<void>(resolve => { timer = setTimeout(resolve, milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function parseUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const { inputTokens, outputTokens, totalTokens } = value;
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number" || typeof totalTokens !== "number" ||
      ![inputTokens, outputTokens, totalTokens].every(token => Number.isSafeInteger(token) && token >= 0)) {
    return null;
  }
  return Object.freeze({ inputTokens, outputTokens, totalTokens });
}

export function createRuntime({ id, workspace, input, backend, emit }: RuntimeOptions) {
  if (!isRecord(input)) throw new TypeError("Mission input must be a JSON object");
  if (!backend || typeof backend.open !== "function" || typeof backend.close !== "function" ||
      typeof emit !== "function") throw new TypeError("Runtime requires a backend and an event sink");

  const artifacts = createArtifacts(workspace, id);
  const missionInput = frozenJson(input) as Record<string, Json>;
  const ajv = new Ajv({ addUsedSchema: false, ownProperties: true });
  const agentIds = new Set<string>();
  const turns = new Map<string, { cancel(): void; interrupt(): void; steer(text: string): Promise<Steering> }>();
  const pending = new Set<Promise<TurnResult>>();
  const backendWork = new Set<Promise<unknown>>();
  const directives: string[] = [];
  const escalations = new Set<string>();
  const decisions = new Map<string, BudgetDecision>();
  const checkpointWaiters = new Set<() => void>();
  let nextTurn = 0;
  let admitting = true;
  let stopped = false;
  let closing: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  function publish(event: RuntimeEvent) {
    try {
      emit(event);
    } catch {
      // An event sink failure must not strand turn results or shutdown.
    }
  }

  function track<T>(work: Promise<T>): Promise<T> {
    backendWork.add(work);
    const remove = () => { backendWork.delete(work); };
    void work.then(remove, remove);
    return work;
  }

  function wakeCheckpoint() {
    for (const wake of checkpointWaiters) wake();
  }

  async function waitForDecisions(waiting: string[]) {
    const pendingDecision = (turnId: string) => escalations.has(turnId) && !decisions.has(turnId);
    if (stopped || !waiting.some(pendingDecision)) return;
    const ready = Promise.withResolvers<void>();
    const wake = () => {
      if (stopped || !waiting.some(pendingDecision)) ready.resolve();
    };
    checkpointWaiters.add(wake);
    try {
      await bounded(ready.promise, checkpointWindowMs);
    } finally {
      checkpointWaiters.delete(wake);
    }
  }

  function closeBackend() {
    closing ??= bounded(Promise.resolve().then(() => backend.close()).catch(() => {}), cleanupWindowMs);
    return closing;
  }

  function createTurn(
    agentId: string, ask: AskInput, previous: Promise<unknown>, getSession: () => Promise<BackendSession>,
  ): Turn {
    const turnId = `turn-${++nextTurn}`;
    const events: RuntimeEvent[] = [];
    let updated = Promise.withResolvers<void>();
    const terminal = Promise.withResolvers<TurnResult>();
    const cancellation = Promise.withResolvers<never>();
    const controller = new AbortController();
    let done = false;
    let backendFinished = false;
    let handle: BackendTurn | undefined;
    let latestUsage: Usage | null = null;
    let interruptRequested = false;
    let interruptSent = false;
    let overrun = false;

    function record(event: RuntimeEvent) {
      const entry = Object.freeze({ ...event, turnId, agentId });
      events.push(entry);
      updated.resolve();
      updated = Promise.withResolvers<void>();
      publish(entry);
    }

    function interrupt() {
      interruptRequested = true;
      if (!handle || interruptSent || backendFinished) return;
      interruptSent = true;
      const activeHandle = handle;
      track(Promise.resolve().then(() => activeHandle.interrupt()).catch(() => {}));
    }

    function reportUsage(event: RuntimeEvent, usage: Usage) {
      latestUsage = usage;
      const budget = ask.budget;
      const crossed = budget && !overrun &&
        (budget.policy === "hard" ? usage.totalTokens >= budget.tokens : usage.totalTokens > budget.tokens);
      if (crossed) {
        overrun = true;
        if (budget.policy === "escalate") escalations.add(turnId);
      }
      record({ ...event, usage });
      if (!crossed) return;
      record({ type: "budget/overrun", budget, usage });
      if (budget.policy === "escalate") record({ type: "budget/escalation", budget, usage });
      if (budget.policy === "hard") interrupt();
    }

    function onEvent(event: RuntimeEvent) {
      if (done || controller.signal.aborted) return;
      const usage = event.type === "usage" ? parseUsage(event.usage) : null;
      if (usage) reportUsage(event, usage);
      else record(event);
    }

    function finish(result: TurnResult) {
      done = true;
      turns.delete(turnId);
      record({ type: "turn/finished", status: result.status, result });
      terminal.resolve(result);
    }

    async function execute() {
      try {
        await Promise.race([previous, cancellation.promise]);
        controller.signal.throwIfAborted();
        record({ type: "turn/started" });
        controller.signal.throwIfAborted();

        const validate = ask.outputSchema ? ajv.compile<Json>(ask.outputSchema) : undefined;
        if (validate && "$async" in validate) throw new Error("Async output schemas are unsupported");
        const session = await Promise.race([getSession(), cancellation.promise]);
        controller.signal.throwIfAborted();
        const starting = track(Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return session.start(ask, onEvent, controller.signal);
        }).then(active => {
          handle = active;
          if (interruptRequested) interrupt();
          // A stopped mission can lose the race to a late handle that rejects independently.
          void active.result.catch(() => {});
          return active;
        }));
        const active = await Promise.race([starting, cancellation.promise]);
        controller.signal.throwIfAborted();
        const raw = await Promise.race([active.result, cancellation.promise]);
        backendFinished = true;
        controller.signal.throwIfAborted();
        const usage = parseUsage(raw.usage);
        if (usage && (!latestUsage || usage.inputTokens !== latestUsage.inputTokens ||
            usage.outputTokens !== latestUsage.outputTokens || usage.totalTokens !== latestUsage.totalTokens)) {
          reportUsage({ type: "usage" }, usage);
        }
        controller.signal.throwIfAborted();

        const result: TurnResult = { ...raw, usage: latestUsage, output: null };
        if (raw.status === "completed" && validate) {
          try {
            const output: unknown = JSON.parse(raw.text);
            if (!validate(output)) throw new Error(ajv.errorsText(validate.errors));
            result.output = output;
          } catch (error) {
            result.status = "failed";
            result.error = `Invalid structured output: ${errorText(error)}`;
          }
        }
        finish(result);
      } catch (error) {
        const result: TurnResult = {
          status: controller.signal.aborted ? "interrupted" : "failed",
          text: "",
          usage: latestUsage,
          output: null,
        };
        if (result.status === "failed") result.error = errorText(error);
        finish(result);
      }
    }

    async function steer(text: string): Promise<Steering> {
      requireText(text, "Steering text");
      if (!handle || done || controller.signal.aborted || backendFinished) return "inactive";
      try {
        return await Promise.race([handle.steer(text), terminal.promise.then(() => "inactive" as const)]);
      } catch {
        return done || controller.signal.aborted ? "inactive" : "unsupported";
      }
    }

    turns.set(turnId, {
      cancel() {
        controller.abort();
        interrupt();
        cancellation.reject(controller.signal.reason);
      },
      interrupt,
      steer,
    });
    record({ type: "turn/queued", ...(ask.budget ? { budget: ask.budget } : {}) });
    void execute();
    return {
      async *events() {
        let index = 0;
        while (true) {
          while (index < events.length) yield events[index++];
          if (done) return;
          await updated.promise;
        }
      },
      result: () => terminal.promise,
      steer,
    };
  }

  const workflow: Workflow = {
    input: missionInput,
    artifacts,
    agent(config) {
      if (!admitting) throw new Error("Runtime is closed to new agent definitions");
      if (!isRecord(config)) throw new TypeError("Agent config must be an object");
      requireText(config.id, "Agent ID");
      requireText(config.model, "Agent model");
      if (typeof config.instructions !== "string") throw new TypeError("Agent instructions must be a string");
      if (config.effort !== undefined) requireText(config.effort, "Agent effort");
      if (agentIds.has(config.id)) throw new Error(`Duplicate agent ID: ${config.id}`);
      agentIds.add(config.id);
      const definition = Object.freeze({ ...config });
      let session: BackendSession | undefined;
      let tail: Promise<unknown> = Promise.resolve();
      async function getSession(): Promise<BackendSession> {
        if (session) return session;
        const opened = await track(Promise.resolve().then(() => {
          if (stopped) throw new Error("Runtime stopped");
          return backend.open(definition, workspace);
        }));
        session = opened;
        return opened;
      }
      return {
        ask(input) {
          if (!admitting) throw new Error("Runtime is closed to new turns");
          const turn = createTurn(definition.id, normalizeAsk(input), tail, getSession);
          const result = turn.result();
          tail = result;
          pending.add(result);
          void result.then(() => { pending.delete(result); });
          return turn;
        },
      };
    },
    async checkpoint(state) {
      const checkpointState = frozenJson(state);
      if (stopped) return { budgetDecisions: [] };
      const waiting = [...escalations];
      publish({ type: "checkpoint", state: checkpointState });
      await waitForDecisions(waiting);
      if (stopped) return { budgetDecisions: [] };

      const control: Control = { budgetDecisions: [] };
      const directive = directives.shift();
      if (directive !== undefined) control.directive = directive;
      for (const turnId of waiting) {
        const decision = decisions.get(turnId);
        if (!decision) continue;
        decisions.delete(turnId);
        escalations.delete(turnId);
        control.budgetDecisions.push(decision);
        if (decision.action === "stop") turns.get(turnId)?.interrupt();
      }
      wakeCheckpoint();
      return control;
    },
  };

  return {
    workflow: Object.freeze(workflow),
    queueDirective(text: string) {
      requireText(text, "Directive");
      if (!stopped) directives.push(text);
    },
    queueDecision(decision: BudgetDecision) {
      if (!isRecord(decision)) return false;
      const { turnId, action } = decision;
      if (typeof turnId !== "string" ||
          (action !== "continue" && action !== "narrow" && action !== "stop") ||
          stopped || !escalations.has(turnId) || decisions.has(turnId)) {
        return false;
      }
      decisions.set(turnId, { turnId, action });
      wakeCheckpoint();
      return true;
    },
    async steer(turnId: string, text: string): Promise<Steering> {
      requireText(turnId, "Turn ID");
      requireText(text, "Steering text");
      return turns.get(turnId)?.steer(text) ?? "inactive";
    },
    stop(): Promise<void> {
      if (stopping) return stopping;
      admitting = false;
      stopped = true;
      stopping = Promise.resolve().then(async () => {
        await Promise.all(pending);
        await bounded(Promise.allSettled([...backendWork]), cleanupWindowMs);
        await closeBackend();
      });
      wakeCheckpoint();
      for (const turn of turns.values()) turn.cancel();
      return stopping;
    },
    async settle(): Promise<void> {
      admitting = false;
      await Promise.all(pending);
      await (stopping ?? closeBackend());
    },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
