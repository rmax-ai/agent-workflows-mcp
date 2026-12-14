import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type {
  AgentConfig, AskInput, Backend, BackendSession, BackendTurn, Steering, TurnEvent,
  TurnResult, Usage,
} from "./contract";

type Fields = Record<string, unknown>;
type Result = Omit<TurnResult, "output">;
type Pending = {
  method: string;
  resolve: (value: Fields) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const rpcTimeoutMs = 30_000;
const maxFrameLength = 16 * 1024 * 1024;
const zeroUsage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
const turnMethods = new Set([
  "turn/started", "turn/completed", "item/started", "item/completed",
  "item/agentMessage/delta", "thread/tokenUsage/updated", "error",
]);

function record(value: unknown): Fields | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Fields;
  }
}

function requiredRecord(value: unknown, field: string): Fields {
  const fields = record(value);
  if (!fields) throw new Error(`Invalid Codex ${field}`);
  return fields;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Invalid Codex ${field}`);
  return value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textInput(text: string) {
  return [{ type: "text", text, text_elements: [] }];
}

function usageBreakdown(value: unknown): Usage {
  const { inputTokens, outputTokens, totalTokens } = requiredRecord(value, "token usage breakdown");
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number" ||
      typeof totalTokens !== "number" ||
      [inputTokens, outputTokens, totalTokens].some(count => !Number.isSafeInteger(count) || count < 0)) {
    throw new Error("Invalid Codex token counts");
  }
  return { inputTokens, outputTokens, totalTokens };
}

class RpcError extends Error {
  constructor(method: string, readonly reason: string, readonly code: number) {
    super(`Codex ${method}: ${reason}`);
  }
}

class AppServer {
  readonly turns = new Map<string, CodexTurn>();
  readonly ready: Promise<void>;
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private nextId = 0;
  private frame = "";
  private failure?: Error;
  private killTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    const args = process.env.SWARM_CODEX_PROXY === "1"
      ? ["app-server", "proxy"]
      : ["app-server", "--listen", "stdio://"];
    this.child = spawn(process.env.SWARM_CODEX_BIN || "codex", args, {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.exited = new Promise(resolve => {
      this.child.once("close", (code, signal) => {
        clearTimeout(this.killTimer);
        this.fail(new Error(`Codex App Server exited (${signal ?? code})`));
        resolve();
      });
    });
    this.child.on("error", error => this.fail(new Error(`Codex App Server process: ${error.message}`)));
    this.child.stdin.on("error", error => this.fail(new Error(`Codex stdin: ${error.message}`)));
    this.child.stdout.on("error", error => this.fail(new Error(`Codex stdout: ${error.message}`)));
    this.child.stdout.on("end", () => {
      this.fail(new Error(this.frame ? "Codex stdout ended mid-frame" : "Codex stdout disconnected"));
    });
    this.child.stdout.on("data", (chunk: Uint8Array) => {
      try {
        this.read(chunk);
      } catch (error) {
        this.fail(new Error(`Malformed Codex App Server message: ${message(error)}`));
      }
    });
    this.ready = this.initialize();
  }

  private async initialize() {
    await this.rpc("initialize", {
      clientInfo: { name: "codex-swarm-mcp", title: "Codex Swarm MCP", version: "0.1.0" },
      capabilities: null,
    });
    this.send({ method: "initialized" });
  }

  rpc(method: string, params: Fields): Promise<Fields> {
    return new Promise((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.fail(new Error(`Codex ${method} timed out after ${rpcTimeoutMs} ms`));
      }, rpcTimeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.fail(new Error(`Codex ${method}: ${message(error)}`));
      }
    });
  }

  private send(envelope: Fields) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify(envelope) + "\n");
  }

  private read(chunk: Uint8Array) {
    this.frame += this.decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = this.frame.indexOf("\n"); end !== -1; end = this.frame.indexOf("\n", start)) {
      if (end - start > maxFrameLength) throw new Error("NDJSON frame too large");
      const line = this.frame.slice(start, end).trim();
      if (line) this.receive(requiredRecord(JSON.parse(line), "NDJSON envelope"));
      if (this.failure) return;
      start = end + 1;
    }
    this.frame = this.frame.slice(start);
    if (this.frame.length > maxFrameLength) throw new Error("NDJSON frame too large");
  }

  private receive(envelope: Fields) {
    const { id, method, params, result, error } = envelope;
    if ("method" in envelope) {
      const name = identifier(method, "method");
      if ("id" in envelope) {
        if (typeof id !== "string" && typeof id !== "number") throw new Error("Invalid server request ID");
        this.send({ id, error: { code: -32601, message: `Unsupported server request: ${name}` } });
      } else if (turnMethods.has(name)) {
        const fields = requiredRecord(params, `${name} params`);
        const threadId = identifier(fields.threadId, `${name} thread ID`);
        this.turns.get(threadId)?.receive(name, fields);
      }
      return;
    }
    if (typeof id !== "number" || ("result" in envelope) === ("error" in envelope)) {
      throw new Error("Invalid Codex RPC response");
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    if ("error" in envelope) {
      const details = requiredRecord(error, "RPC error");
      if (typeof details.code !== "number" || typeof details.message !== "string") {
        throw new Error("Invalid Codex RPC error");
      }
      pending.reject(new RpcError(pending.method, details.message, details.code));
    } else {
      pending.resolve(requiredRecord(result, "RPC result"));
    }
    clearTimeout(pending.timer);
    this.pending.delete(id);
  }

  fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.frame = "";
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    for (const turn of this.turns.values()) turn.fail(error);
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGTERM");
      this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 1_000);
    }
  }

  close(): Promise<void> {
    this.fail(new Error("Codex backend closed"));
    return this.exited;
  }
}

class CodexTurn implements BackendTurn {
  readonly result: Promise<Result>;
  private readonly resolve: (result: Result) => void;
  private readonly buffered: Array<{ method: string; fields: Fields; turnId: string }> = [];
  private readonly completedItems = new Set<string>();
  private id?: string;
  private done = false;
  private finalAnswer?: string;
  private assistantText = "";
  private readonly toolFailures: NonNullable<Result["toolFailures"]>[number][] = [];
  private turnError?: string;
  private usage: Usage | null = null;
  private hasCumulativeUsage = false;
  private interrupting?: Promise<void>;
  private interruptTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly server: AppServer,
    private readonly threadId: string,
    private readonly onEvent: (event: TurnEvent) => void,
    private readonly signal: AbortSignal,
    private readonly baseline: Usage,
    private readonly updateTotal: (usage: Usage) => void,
  ) {
    const deferred = Promise.withResolvers<Result>();
    this.result = deferred.promise;
    this.resolve = deferred.resolve;
    signal.addEventListener("abort", this.abort, { once: true });
  }

  async start(input: AskInput, effort: AgentConfig["effort"]): Promise<void> {
    if (this.signal.aborted) {
      this.finish("interrupted");
      return;
    }
    try {
      const response = await this.server.rpc("turn/start", {
        threadId: this.threadId, input: textInput(input.prompt), effort, outputSchema: input.outputSchema,
      });
      if (this.done) return;
      const turn = requiredRecord(response.turn, "turn/start turn");
      this.id = identifier(turn.id, "turn/start turn ID");
      for (const event of this.buffered) {
        if (this.done) break;
        if (event.turnId === this.id) this.handle(event.method, event.fields);
      }
      this.buffered.length = 0;
      if (!this.done && turn.status !== "inProgress") this.complete(turn);
      if (this.signal.aborted) this.abort();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(message(error));
      this.fail(failure);
      if (!(error instanceof RpcError)) this.server.fail(failure);
    }
  }

  receive(method: string, fields: Fields) {
    const turnId = method === "turn/started" || method === "turn/completed"
      ? identifier(requiredRecord(fields.turn, `${method} turn`).id, `${method} turn ID`)
      : identifier(fields.turnId, `${method} turn ID`);
    if (this.id === undefined) {
      this.buffered.push({ method, fields, turnId });
    } else if (turnId === this.id) {
      this.handle(method, fields);
    }
  }

  private handle(method: string, fields: Fields) {
    switch (method) {
      case "turn/started":
        if (requiredRecord(fields.turn, "turn/started turn").status !== "inProgress") {
          throw new Error("Invalid status in Codex turn/started");
        }
        break;
      case "turn/completed":
        this.complete(requiredRecord(fields.turn, "turn/completed turn"));
        break;
      case "item/completed":
        this.itemCompleted(fields.item);
        break;
      case "thread/tokenUsage/updated":
        this.updateUsage(requiredRecord(fields.tokenUsage, "tokenUsage"));
        break;
      case "error": {
        const error = requiredRecord(fields.error, "turn error");
        if (typeof error.message !== "string" || typeof fields.willRetry !== "boolean") {
          throw new Error("Invalid Codex turn error");
        }
        if (!fields.willRetry) this.turnError = error.message;
        this.onEvent({ type: "error", error: error.message, willRetry: fields.willRetry });
        break;
      }
      default:
        this.onEvent({ ...fields, type: method });
    }
  }

  private updateUsage(snapshot: Fields) {
    if (snapshot.total == null) {
      // Older peers may only provide a request snapshot.
      if (this.hasCumulativeUsage) return;
      this.usage = usageBreakdown(snapshot.last);
    } else {
      const total = usageBreakdown(snapshot.total);
      this.hasCumulativeUsage = true;
      this.updateTotal(total);
      this.usage = {
        inputTokens: Math.max(0, total.inputTokens - this.baseline.inputTokens),
        outputTokens: Math.max(0, total.outputTokens - this.baseline.outputTokens),
        totalTokens: Math.max(0, total.totalTokens - this.baseline.totalTokens),
      };
    }
    this.onEvent({ type: "usage", usage: { ...this.usage } });
  }

  private itemCompleted(value: unknown) {
    const item = requiredRecord(value, "completed item");
    const id = identifier(item.id, "completed item ID");
    const type = identifier(item.type, "completed item type");
    if (this.completedItems.has(id)) return;
    this.completedItems.add(id);
    if (type === "agentMessage") {
      if (typeof item.text !== "string") throw new Error("Invalid Codex assistant message text");
      if (item.phase === "final_answer") this.finalAnswer = item.text;
      if (item.phase == null) this.assistantText = item.text;
    }
    this.onEvent({ type: "item/completed", item });
    if (item.status === "failed" || item.status === "declined" || item.success === false ||
        (typeof item.exitCode === "number" && item.exitCode !== 0) || record(item.result)?.isError === true) {
      this.toolFailures.push({
        id, type,
        ...(typeof item.status === "string" ? { status: item.status } : {}),
        ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
      });
      this.onEvent({ type: "tool/failed", item });
    }
  }

  private complete(turn: Fields) {
    const { status, items } = turn;
    if (status !== "completed" && status !== "failed" && status !== "interrupted") {
      throw new Error("Invalid terminal status in Codex turn");
    }
    if (!Array.isArray(items)) throw new Error("Invalid completed Codex turn items");
    for (const item of items) this.itemCompleted(item);
    const error = record(turn.error)?.message;
    this.finish(status, typeof error === "string" ? error :
      status === "failed" ? this.turnError ?? "Codex turn failed" : undefined);
  }

  async steer(text: string): Promise<Steering> {
    if (this.done || this.signal.aborted || this.id === undefined) return "inactive";
    const turnId = this.id;
    try {
      const response = await this.server.rpc("turn/steer", {
        threadId: this.threadId, expectedTurnId: turnId, input: textInput(text),
      });
      if (response.turnId !== turnId) {
        const error = new Error("Codex turn/steer returned an unexpected turn ID");
        this.server.fail(error);
        throw error;
      }
      return "accepted";
    } catch (error) {
      if (error instanceof RpcError) {
        if (this.done || /no active turn|turn (?:id )?mismatch|expected turn id/i.test(error.reason)) {
          return "inactive";
        }
        if (error.code === -32601) return "unsupported";
      }
      throw error;
    }
  }

  interrupt(): Promise<void> {
    if (this.done || this.id === undefined) return Promise.resolve();
    return this.interrupting ??= this.requestInterrupt(this.id);
  }

  private async requestInterrupt(turnId: string) {
    try {
      await this.server.rpc("turn/interrupt", { threadId: this.threadId, turnId });
    } catch (error) {
      if (this.done) return;
      this.server.fail(new Error(`Codex turn/interrupt: ${message(error)}`));
      throw error;
    }
    if (!this.done) {
      this.interruptTimer = setTimeout(() => {
        this.server.fail(new Error("Codex did not complete the interrupted turn"));
      }, rpcTimeoutMs);
    }
  }

  private readonly abort = () => {
    // The rejection is also delivered through result if the turn is still active.
    void this.interrupt().catch(() => {});
  };

  fail(error: Error) {
    this.finish("failed", error.message);
  }

  private finish(status: Result["status"], error?: string) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.interruptTimer);
    this.buffered.length = 0;
    this.signal.removeEventListener("abort", this.abort);
    this.server.turns.delete(this.threadId);
    this.resolve({
      status,
      text: this.finalAnswer ?? this.assistantText,
      usage: this.usage,
      ...(error === undefined ? {} : { error }),
      ...(this.toolFailures.length ? { toolFailures: [...this.toolFailures] } : {}),
    });
  }
}

export function createCodexBackend(): Backend {
  let server: AppServer | undefined;
  let closed = false;
  return {
    async open(config, workspace): Promise<BackendSession> {
      if (closed) throw new Error("Codex backend closed");
      const app = server ??= new AppServer();
      await app.ready;
      const model = config.model === "scout" ? process.env.SWARM_SCOUT_MODEL || undefined :
        config.model === "analyst" ? process.env.SWARM_ANALYST_MODEL || undefined : config.model;
      const response = await app.rpc("thread/start", {
        model, cwd: workspace, developerInstructions: config.instructions,
        approvalPolicy: "never", sandbox: "workspace-write",
      });
      const threadId = identifier(requiredRecord(response.thread, "thread/start thread").id, "thread ID");
      let total = zeroUsage;
      return {
        async start(input, onEvent, signal) {
          if (closed) throw new Error("Codex backend closed");
          if (app.turns.has(threadId)) throw new Error("Codex session already has an active turn");
          const turn = new CodexTurn(app, threadId, onEvent, signal, total, usage => { total = usage; });
          app.turns.set(threadId, turn);
          await turn.start(input, config.effort);
          return turn;
        },
      };
    },
    close() {
      closed = true;
      return server?.close();
    },
  };
}
