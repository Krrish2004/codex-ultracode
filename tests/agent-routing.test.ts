import assert from "node:assert/strict";
import test from "node:test";
import type { Codex, ThreadOptions } from "@openai/codex-sdk";
import {
  buildRunnerResolver, CodexSdkAgentRunner, InMemoryWorkflowJournal, runWorkflow, ScriptedAgentRunner,
  type WorkflowProgressAgent,
} from "../src/index.js";

const meta = 'export const meta = {name:"routing", description:"Agent routing"}\n';
const script = meta + `
phase("Plan")
await agent("one", {label: "A", provider: "reader", model: "original", effort: "low"})
await agent("two", {label: "B", provider: "reader"})
phase("Check")
return agent("three", {label: "C", provider: "reader"})
`;

function captureCodex(threads: ThreadOptions[]): Codex {
  return {
    startThread(options: ThreadOptions) {
      threads.push(options);
      return { async run() { return { finalResponse: "ok" }; } };
    },
  } as unknown as Codex;
}

test("settings override bundled models per phase, label and index without changing provider access", async () => {
  const threads: ThreadOptions[] = [];
  const runner = buildRunnerResolver({
    default: "reader",
    providers: {
      reader: { backend: "codex", model: "original", reasoning: "low", sandbox: "read-only" },
      writer: { backend: "codex", model: "chosen", sandbox: "workspace-write" },
    },
  }, {
    forProvider(name, def, model) {
      assert.equal(name, "reader");
      assert.ok(model);
      assert.equal(def.sandbox, "read-only");
      return new CodexSdkAgentRunner({
        codex: captureCodex(threads), model, sandboxMode: def.sandbox,
        modelReasoningEffort: "low", networkAccessEnabled: false,
      });
    },
  });
  const journal = new InMemoryWorkflowJournal();
  const events: WorkflowProgressAgent[] = [];
  const options = {
    runner, journal, runId: "routing",
    agentSettings: {
      all: { model: "chosen", effort: "high" },
      agents: { "phase:Plan": { effort: "ultra" }, "label:B": { model: "second" }, "2": { effort: "xhigh" } },
    } as const,
  };
  const expected = [["chosen", "ultra"], ["second", "xhigh"], ["chosen", "high"]];
  for (const state of ["completed", "cached"]) {
    events.length = 0;
    await runWorkflow(script, { ...options, onProgress(event) { if (event.type === "agent") events.push(event); } });
    assert.deepEqual(events.filter(e => e.state === state).map(e => [e.model, e.effort]), expected);
    for (const event of events.filter(e => e.state === "started")) {
      assert.deepEqual([event.options?.model, event.options?.effort], expected[event.index! - 1]);
    }
  }
  assert.deepEqual(threads.map(t => [t.model, t.modelReasoningEffort]), expected);
  assert.ok(threads.every(t => t.sandboxMode === "read-only" && t.networkAccessEnabled === false));
});

test("an operator model overrides a bare Codex runner, unlike an unmatched script hint", async () => {
  const threads: ThreadOptions[] = [];
  const runner = new CodexSdkAgentRunner({
    codex: captureCodex(threads), model: "default", modelReasoningEffort: "high",
  });
  const journal = new InMemoryWorkflowJournal();
  const body = meta + 'return agent("same", {model: "hint"})';
  for (const all of [{}, { model: "hint" }, { model: "hint", effort: "persistent" as const }]) {
    await runWorkflow(body, { runner, journal, runId: "same", agentSettings: { all } });
  }
  assert.deepEqual(threads.map(t => [t.model, t.modelReasoningEffort]), [
    ["default", "high"], ["hint", "high"], ["hint", "persistent"],
  ]);
});

test("a model override keeps the implicit provider and leaves non-Codex routing alone", async () => {
  const selected: Array<[string, string | undefined, string | undefined]> = [];
  const runner = buildRunnerResolver({
    default: "reader",
    providers: {
      reader: { backend: "codex", model: "original", reasoning: "high" },
      other: { backend: "gemini", model: "elsewhere" },
    },
  }, {
    forProvider(name, _def, model) {
      return new ScriptedAgentRunner(call => {
        selected.push([name, model, call.options.effort]);
        return "ok";
      });
    },
  });
  await runWorkflow(meta + 'await agent("one"); return agent("two", {model: "elsewhere"})', {
    runner, agentSettings: { all: { model: "unlisted", effort: "max" } },
  });
  assert.deepEqual(selected, [["reader", "unlisted", "max"], ["other", "elsewhere", undefined]]);
});

test("effort-only settings respect provider model support before dispatch", async () => {
  const runner = buildRunnerResolver({
    default: "reader",
    providers: { reader: { backend: "codex", model: "gpt-6.2-sol", reasoning: "high" } },
  }, {
    forProvider() { return new ScriptedAgentRunner(() => "ok"); },
  });
  const body = meta + 'return agent("test")';
  await assert.rejects(runWorkflow(body, {
    runner, agentSettings: { all: { effort: "persistent" } },
  }), /gpt-6\.2-sol does not support persistent/);
  const events: WorkflowProgressAgent[] = [];
  await runWorkflow(body, { runner, onProgress(event) { if (event.type === "agent") events.push(event); } });
  assert.deepEqual(events.map(event => [event.state, event.model, event.effort]), [
    ["started", "gpt-6.2-sol", "high"],
    ["completed", "gpt-6.2-sol", "high"],
  ]);
});
