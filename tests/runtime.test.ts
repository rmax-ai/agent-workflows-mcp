import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend, BackendTurn, RuntimeEvent, TurnResult } from "../src/contract";
import { createRuntime } from "../src/runtime";
import { createArtifacts, listArtifacts } from "../src/artifacts";

const workspaces: string[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function workspace() {
  const path = await mkdtemp(join(tmpdir(), "workflow-contract-"));
  workspaces.push(path);
  await mkdir(join(path, "artifacts"));
  return path;
}

const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
type BackendResult = Omit<TurnResult, "output">;
async function setup() {
  const events: RuntimeEvent[] = [];
  const sessions: string[] = [];
  const prompts: string[] = [];
  const interrupted: string[] = [];
  const backend: Backend = {
    async open(config) {
      sessions.push(config.id);
      return {
        async start(input, notify): Promise<BackendTurn> {
          prompts.push(input.prompt);
          const { promise, resolve } = Promise.withResolvers<BackendResult>();
          const isHeld = input.prompt === "hold";
          queueMicrotask(() => {
            notify({ type: "usage", usage });
            if (!isHeld) resolve({ status: "completed", text: input.prompt, usage });
          });
          return {
            result: promise,
            async steer() {
              resolve({ status: "completed", text: "steered", usage });
              return "accepted";
            },
            async interrupt() {
              interrupted.push(config.id);
              resolve({ status: "interrupted", text: "", usage });
            },
          };
        },
      };
    },
    close() {},
  };
  const runtime = createRuntime({
    id: "contract", workspace: await workspace(), input: { question: "Q", nested: { value: 1 } },
    backend, emit: event => events.push(event),
  });
  const agent = (id: string) => runtime.workflow.agent({ id, model: "scout", instructions: "Research" });
  return { runtime, agent, events, sessions, prompts, interrupted };
}

test("agents are lazy and persistent, and terminal results and event streams can be read independently", async () => {
  const { agent, sessions, prompts, runtime } = await setup();
  const first = agent("first");
  const second = agent("second");
  expect(sessions).toEqual([]);
  expect(Object.isFrozen(runtime.workflow.input.nested)).toBe(true);
  const turn = first.ask({ prompt: "one" });
  const results = await Promise.all([
    turn.result(),
    first.ask({ prompt: "two" }).result(),
    second.ask({ prompt: "independent" }).result(),
  ]);
  expect(results.map(x => x.text)).toEqual(["one", "two", "independent"]);
  expect(sessions.sort()).toEqual(["first", "second"]);
  expect(prompts.indexOf("one")).toBeLessThan(prompts.indexOf("two"));
  const events = await Array.fromAsync(turn.events());
  expect(events).toContainEqual(expect.objectContaining({ type: "usage", usage }));
  expect(await Array.fromAsync(turn.events())).toEqual(events);
  expect(await turn.steer("late")).toBe("inactive");
});

test("structured output is validated before a successful terminal outcome", async () => {
  const { agent } = await setup();
  const worker = agent("structured");
  const outputSchema = {
    type: "object", properties: { sufficient: { type: "boolean" } },
    required: ["sufficient"], additionalProperties: false,
  };
  expect(await worker.ask({ prompt: '{"sufficient":true}', outputSchema }).result()).toMatchObject({
    status: "completed", output: { sufficient: true }, usage,
  });
  expect(await worker.ask({ prompt: '{"sufficient":3}', outputSchema }).result()).toMatchObject({
    status: "failed", output: null, usage,
  });
});

test("budget policies expose usage, overrun, escalation and interruption", async () => {
  const { agent, events, runtime, interrupted } = await setup();
  const worker = agent("budget");
  expect((await worker.ask({ prompt: "soft", budget: { tokens: 2 } }).result()).status).toBe("completed");
  expect((await worker.ask({ prompt: "escalate", budget: { tokens: 2, policy: "escalate" } }).result()).status).toBe("completed");
  const escalation = events.find(x => x.type === "budget/escalation");
  expect(escalation?.turnId).toBeDefined();
  const checkpoint = runtime.workflow.checkpoint({ phase: "review" });
  runtime.queueDirective("Narrow scope");
  expect(runtime.queueDecision({ turnId: escalation!.turnId!, action: "narrow" })).toBe(true);
  expect(await checkpoint).toEqual({
    directive: "Narrow scope",
    budgetDecisions: [{ turnId: escalation!.turnId!, action: "narrow" }],
  });
  expect(await runtime.workflow.checkpoint(null)).toEqual({ budgetDecisions: [] });
  expect((await worker.ask({ prompt: "hold", budget: { tokens: 10, policy: "hard" } }).result()).status).toBe("interrupted");
  expect(interrupted).toEqual(["budget"]);
  expect(events.filter(x => x.type === "budget/overrun").length).toBeGreaterThanOrEqual(2);
});

test("artifact references point to direct worker files and reject foreign references and symlinks", async () => {
  const path = await workspace();
  const artifacts = createArtifacts(path, "contract");
  await writeFile(join(path, "artifacts", "report.md"), "evidence");
  const id = await artifacts.id("report.md");
  expect(await artifacts.id("report.md")).toBe(id);
  expect(new TextDecoder().decode(await artifacts.get(id))).toBe("evidence");
  expect(await listArtifacts(path, "contract")).toContainEqual({ name: "report.md", id });
  await expect(createArtifacts(path, "other").get(id)).rejects.toThrow();
  await expect(artifacts.put("../escape", "bad")).rejects.toThrow();
  await symlink(join(path, "artifacts", "report.md"), join(path, "artifacts", "alias.md"));
  await expect(artifacts.id("alias.md")).rejects.toThrow();
});

test("stop resolves active and queued turns and closes admission", async () => {
  const { agent, runtime, events, prompts } = await setup();
  const worker = agent("stop");
  const held = worker.ask({ prompt: "hold" });
  const queued = worker.ask({ prompt: "must not run" });
  while (!events.some(event => event.type === "usage")) await Bun.sleep(1);
  await runtime.stop();
  expect((await held.result()).status).toBe("interrupted");
  expect((await queued.result()).status).toBe("interrupted");
  expect(prompts).toEqual(["hold"]);
  expect(() => worker.ask({ prompt: "too late" })).toThrow();
});
