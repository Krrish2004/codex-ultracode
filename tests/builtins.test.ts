import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FakeAgentRunner } from "../src/cli/commands.js";
import { loadProviderConfig, runWorkflow, ScriptedAgentRunner, type ScriptedAgentHandler } from "../src/index.js";

const askScript = new URL("../workflows/ask.js", import.meta.url);
const demoScript = new URL("../workflows/demo.js", import.meta.url);

async function ask(handler: ScriptedAgentHandler, ultra = true, task = "Explain how to improve the checkout") {
  const runner = new ScriptedAgentRunner(handler);
  const run = await runWorkflow<string>(await readFile(askScript, "utf8"), {
    args: { task, ultra }, runner, maxAgents: 6, concurrency: 3, agentMaxAttempts: 1,
  });
  return { ...run, calls: runner.calls };
}

test("built-in provider runs read-only Codex using the existing login", async () => {
  const location = new URL("../workflows/readonly.config.mjs", import.meta.url);
  const { config } = await loadProviderConfig(fileURLToPath(location));
  assert.equal(config.default, "codex");
  const provider = config.providers.codex!;
  assert.equal(provider.model, "gpt-6.2-sol");
  assert.ok(Object.values(config.providers).some(({ model }) => model === "gpt-6.3-astra"));
  for (const [name, def] of Object.entries(config.providers)) {
    assert.equal(def.backend, "codex", name);
    assert.equal(def.reasoning, "medium", name);
    assert.equal(def.approval, "never", name);
    assert.equal(def.sandbox, "read-only", name);
    assert.equal(def.networkAccess, false, name);
    assert.equal(def.webSearch, false, name);
    assert.equal(def.mcp, false, name);
  }
});

test("ask without Ultracode sends a single read-only request and rejects empty inputs", async () => {
  const run = await ask(() => "Try a simpler form.", false);
  assert.equal(run.result, "Try a simpler form.");
  assert.equal(run.agentCount, 1);
  assert.deepEqual(run.phases, ["Answer"]);
  assert.match(run.calls[0]!.prompt, /improve the checkout/);
  await assert.rejects(ask(() => "unused", true, "   "), /task/i);
  await assert.rejects(ask(() => null, false), /answer/i);
});

test("Ultracode bounds a plan, investigates in parallel and passes the evidence to the verifier and author", async () => {
  let started = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const timeout = setTimeout(release, 3000);
  timeout.unref();
  const observed: number[] = [];
  const run = await ask(async (call) => {
    if (call.phase === "Plan") {
      return JSON.stringify(["Price", "  ", "Price", 42, "Timing", "Receipts", "Ignored query"]);
    }
    if (call.phase === "Investigate") {
      if (++started === 3) release();
      await gate;
      observed.push(started);
      return "Finding " + call.index;
    }
    if (call.phase === "Verify") return "Disputed finding 3";
    return "Fix the receipt";
  });
  assert.deepEqual(run.phases, ["Plan", "Investigate", "Verify", "Synthesize"]);
  assert.equal(run.agentCount, 6);
  clearTimeout(timeout);
  assert.deepEqual(observed, [3, 3, 3]);
  assert.equal(run.result, "Fix the receipt");
  assert.equal(run.failures.length, 0);
  assert.equal(run.calls.some((call) => call.prompt.includes("Ignored query")), false);
  for (const finding of ["Finding 2", "Finding 3", "Finding 4"]) {
    assert.ok(run.calls[4]!.prompt.includes(finding));
  }
  assert.match(run.calls[5]!.prompt, /Disputed finding 3/);
});

test("an unusable planner response still yields a bounded parallel workflow in fake mode", async () => {
  const run = await ask((call) => "fake:" + call.prompt);
  assert.equal(run.failures.length, 0);
  assert.ok(run.calls.filter((call) => call.phase === "Investigate").length >= 2);
  assert.match(run.logs.join(" "), /fallback/i);
  assert.match(run.result, /fake:/);
});

test("partial results identify missing work and unverified conclusions", async () => {
  const run = await ask((call) => {
    if (call.phase === "Plan") return '["Prices","Invoices"]';
    if (call.phase === "Investigate" && call.index === 2) throw new Error("No data");
    if (call.phase === "Verify") return null;
    if (call.phase === "Synthesize") return "Clarify invoice IDs";
    return "Found an invoice";
  });
  assert.equal(run.agentCount, 5);
  assert.equal(run.failures.length, 1);
  assert.match(run.result, /Prices/);
  assert.match(run.result, /unverified/i);
  assert.match(run.result, /Clarify invoice IDs/);
});

test("ask salvages evidence on synthesis failure and never presents an empty investigation as a success", async () => {
  const run = await ask((call) => {
    if (call.phase === "Plan") return '["Totals"]';
    if (call.phase === "Investigate") return "Rounding error";
    if (call.phase === "Verify") return "Confirmed at line 12";
    return null;
  });
  assert.equal(run.agentCount, 4);
  assert.match(run.result, /synthesis/i);
  assert.match(run.result, /Rounding error/);
  assert.match(run.result, /Confirmed at line 12/);
  await assert.rejects(ask(() => null), /investigation/i);
});

test("demo refuses live execution and uses real orchestration with simulated agents", async (t) => {
  const script = await readFile(demoScript, "utf8");
  const runner = new ScriptedAgentRunner((call) => "fake:" + call.prompt);
  const original = process.env.CODEX_WORKFLOW_FAKE_AGENT;
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_WORKFLOW_FAKE_AGENT;
    else process.env.CODEX_WORKFLOW_FAKE_AGENT = original;
  });
  delete process.env.CODEX_WORKFLOW_FAKE_AGENT;
  await assert.rejects(runWorkflow(script, { runner }), /fake|demo/i);
  assert.equal(runner.calls.length, 0);
  process.env.CODEX_WORKFLOW_FAKE_AGENT = "1";
  const answers: string[] = [];
  const run = await runWorkflow(script, {
    runner: new FakeAgentRunner(),
    onProgress(event) {
      if (event.type === "agent" && event.state === "completed") answers.push(String(event.result));
    },
  });
  assert.match(run.meta.name, /demo/i);
  assert.equal(run.failures.length, 0);
  assert.ok(run.phases.length >= 3);
  assert.ok(run.agentCount > run.phases.length);
  assert.match(JSON.stringify(run.result), /demo|simulated/i);
  assert.equal(answers.length, 5);
  assert.ok(answers.every((answer) => answer.includes("Simulated")));
  assert.match(answers.join(" "), /[Rr]eservation/);
  assert.ok(run.durationMs >= 3000);
});

test("a demo agent aborts cleanly and regular fake agents keep their existing behavior", async () => {
  const runner = new FakeAgentRunner();
  const call = { runId: "wf_demo", index: 2, prompt: "Inspect a reservation", cacheKey: "k" };
  const controller = new AbortController();
  const options = { agentType: "book-exchange-demo", demoResult: "Sample result" };
  const pending = runner.run({ ...call, options }, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(await runner.run({ ...call, options: {} }), "fake:" + call.prompt);
  assert.equal(await runner.run({ ...call, options: { schema: { type: "object" } } }), "{}");
});
