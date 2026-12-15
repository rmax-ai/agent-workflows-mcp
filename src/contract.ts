export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Schema = Record<string, unknown>;
export type AgentConfig = Readonly<{
  id: string;
  model: string;
  effort?: string;
  instructions: string;
}>;
export type BudgetPolicy = "soft" | "hard" | "escalate";
export type AskInput = {
  prompt: string;
  budget?: { tokens: number; policy?: BudgetPolicy };
  outputSchema?: Schema;
};
export type Usage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};
export type TurnResult = {
  status: "completed" | "failed" | "interrupted";
  text: string;
  output: Json;
  usage: Usage | null;
  error?: string;
  toolFailures?: ReadonlyArray<{ id: string; type: string; status?: string; exitCode?: number }>;
};
export type Steering = "accepted" | "inactive" | "unsupported";
export type TurnEvent = { type: string; [key: string]: unknown };
export interface Turn {
  events(): AsyncIterable<TurnEvent>;
  result(): Promise<TurnResult>;
  steer(text: string): Promise<Steering>;
}
export type BudgetDecision = { turnId: string; action: "continue" | "narrow" | "stop" };
export type Control = {
  directive?: string;
  budgetDecisions: BudgetDecision[];
};
export interface Artifacts {
  put(name: string, data: string | Uint8Array): Promise<string>;
  get(id: string): Promise<Uint8Array>;
  id(name: string): Promise<string>;
}
export interface Workflow {
  readonly input: Readonly<Record<string, Json>>;
  agent(config: AgentConfig): { ask(input: AskInput): Turn };
  checkpoint(state: Json): Promise<Control>;
  readonly artifacts: Artifacts;
}
export interface BackendTurn {
  result: Promise<Omit<TurnResult, "output">>;
  steer(text: string): Promise<Steering>;
  interrupt(): Promise<void>;
}
export interface BackendSession {
  start(input: AskInput, onEvent: (event: TurnEvent) => void, signal: AbortSignal): Promise<BackendTurn>;
}
export interface Backend {
  open(config: AgentConfig, workspace: string): Promise<BackendSession>;
  close(): void | Promise<void>;
}
export type RuntimeEvent = TurnEvent & { turnId?: string; agentId?: string };
export type MissionCommand =
  | { kind: "start"; id: string; code: string; input: Record<string, Json>; persist?: boolean }
  | { kind: "directive"; requestId: string; text?: string; decision?: BudgetDecision }
  | { kind: "steer"; requestId: string; turnId: string; text: string }
  | { kind: "stop" };
export type MissionMessage =
  | { kind: "event"; event: RuntimeEvent }
  | { kind: "reply"; requestId: string; status: "queued" | Steering }
  | { kind: "terminal"; status: "completed" | "failed" | "interrupted"; output?: Json; error?: string };
