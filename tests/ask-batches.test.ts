import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRunnerResolver, loadProviderConfig, runWorkflow, ScriptedAgentRunner, type ScriptedAgentHandler } from "../src/index.js";

const script = await readFile(new URL("../workflows/ask.js", import.meta.url), "utf8");
const { config } = await loadProviderConfig(fileURLToPath(new URL("../workflows/readonly.config.mjs", import.meta.url)));
const plan = (count: number) => JSON.stringify({ phases: [{ name: "Trace", tasks: Array.from(
  { length: count }, (_, i) => ({ id: "q" + i, question: "Trace path " + i, kind: "investigate", dependsOn: [] }),
) }] });
const review = (id: string) => JSON.stringify({ review: "Checked " + id, repair: { taskId: id, question: "Check " + id } });

async function ask(maxAgents: number, handler: ScriptedAgentHandler, reportDir?: string) {
  const runner = new ScriptedAgentRunner(handler);
  const run = await runWorkflow<string>(script, {
    args: { task: "Examine the paths", ultra: true, maxAgents, size: "large" },
    runner: buildRunnerResolver(config, { forProvider: () => runner }),
    maxAgents, concurrency: 4, agentMaxAttempts: 1, ...(reportDir ? { reportDir } : {}),
  });
  return { ...run, calls: runner.calls };
}

test("large plans check disjoint batches in parallel and recheck targeted repairs before synthesis", async (t) => {
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  const timer = setTimeout(unblock, 2000);
  t.after(() => clearTimeout(timer));
  let started = 0;
  const simultaneous: number[] = [];
  const run = await ask(13, async (call) => {
    if (call.phase === "Plan") return plan(6);
    if (call.phase === "Trace") return "Evidence " + call.options.label;
    if (call.phase === "Verify") {
      if (++started === 2) unblock();
      await gate;
      simultaneous.push(started);
      return review(call.prompt.includes("Evidence q0") ? "q0" : "q5");
    }
    if (call.phase === "Repair") return "Recovered " + (call.prompt.includes("Check q0") ? "q0" : "q5");
    if (call.phase === "Recheck") return "Repairs independently confirmed";
    return "Combined answer";
  });
  assert.deepEqual(simultaneous, [2, 2]);
  assert.equal(run.agentCount, 13);
  const checks = run.calls.filter((c) => c.phase === "Verify");
  for (let i = 0; i < 6; i++) {
    assert.equal(checks.filter((c) => c.prompt.includes("Evidence q" + i)).length, 1);
  }
  assert.equal(run.calls.filter((c) => c.phase === "Repair").length, 2);
  const recheck = run.calls.find((c) => c.phase === "Recheck")!;
  assert.equal(recheck.options.model, "gpt-6.2-sol");
  assert.equal(recheck.options.effort, "medium");
  for (const id of ["q0", "q5"]) assert.ok(recheck.prompt.includes("Recovered " + id));
  assert.match(run.calls.at(-1)!.prompt, /Repairs independently confirmed/);
  assert.equal(run.result, "Combined answer");
});

test("failed checks and out-of-batch repairs identify exactly which reports lack review", async () => {
  const run = await ask(13, (call) => {
    if (call.phase === "Plan") return plan(6);
    if (call.phase === "Trace") return "Evidence " + call.options.label;
    if (call.phase === "Verify") {
      if (call.prompt.includes("Evidence q0")) throw new Error("down");
      return review("q0");
    }
    return "Partial answer";
  });
  assert.equal(run.failures.length, 1);
  assert.equal(run.calls.some((c) => c.phase === "Repair"), false);
  assert.match(run.result, /unverified/i);
  for (let i = 0; i < 6; i++) assert.ok(run.result.includes("q" + i));
  assert.match(run.result, /invalid evidence repair/i);
  assert.match(run.result, /Partial answer/);
});

test("a tight call cap retains synthesis and reports both missing and unchecked repairs", async () => {
  const run = await ask(11, (call) => {
    if (call.phase === "Plan") return plan(6);
    if (call.phase === "Trace") return "Evidence " + call.options.label;
    if (call.phase === "Verify") return review(call.prompt.includes("Evidence q0") ? "q0" : "q5");
    if (call.phase === "Repair") return "Recovered q0";
    return "Partial answer";
  });
  assert.equal(run.agentCount, 11);
  assert.equal(run.calls.at(-1)!.phase, "Synthesize");
  assert.equal(run.calls.filter((c) => c.phase === "Repair").length, 1);
  assert.match(run.result, /budget.*q5/i);
  assert.match(run.result, /q0.*unverified/i);
});

test("wide plans retain a path to every long report without copying full text into synthesis", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ask-reports-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = await ask(25, (call) => {
    if (call.phase === "Plan") return plan(22);
    if (call.phase === "Trace") return call.options.label + "x".repeat(5500);
    if (call.phase === "Verify") return JSON.stringify({ review: "Reviewed", repair: null });
    return "Summary";
  }, dir);
  const prompt = run.calls.at(-1)!.prompt;
  assert.ok(prompt.length < 65_536);
  assert.equal(prompt.match(/Full report:/g)?.length, 22);
  assert.equal(run.result, "Summary");
});
