import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildRunnerResolver, loadProviderConfig, runWorkflow, ScriptedAgentRunner, type ScriptedAgentHandler } from "../src/index.js";

const script = await readFile(new URL("../workflows/ask.js", import.meta.url), "utf8");
const { config } = await loadProviderConfig(fileURLToPath(new URL("../workflows/readonly.config.mjs", import.meta.url)));
const task = (id: string, dependsOn: string[] = [], kind = "investigate") =>
  ({ id, question: "Investigate " + id, kind, dependsOn });
const phase = (name: string, ...tasks: ReturnType<typeof task>[]) => ({ name, tasks });
const plan = (...phases: ReturnType<typeof phase>[]) => JSON.stringify({ phases });
const review = (repair: { taskId: string; question: string } | null = null) =>
  JSON.stringify({ review: "Independent review", repair });

async function ask(handler: ScriptedAgentHandler, maxAgents?: unknown, ultra = true) {
  const runner = new ScriptedAgentRunner(handler);
  const run = await runWorkflow<string>(script, {
    args: { task: "Investigate checkout correctness", ultra, maxAgents },
    runner: buildRunnerResolver(config, { forProvider: () => runner }),
    maxAgents: 64, concurrency: 8, agentMaxAttempts: 1,
  });
  return { ...run, calls: runner.calls };
}

test("adaptive tasks follow dependencies while independent work runs across phases", async (t) => {
  const started = new Set<string>();
  let timingFinished = false;
  let releaseIndependent!: () => void;
  const independent = new Promise<void>((resolve) => { releaseIndependent = resolve; });
  const timer = setTimeout(releaseIndependent, 3000);
  t.after(() => clearTimeout(timer));

  const run = await ask(async (call) => {
    if (call.phase === "Plan") {
      return JSON.stringify({
        phases: [
          phase("Choose approach", task("choice", ["design", "timing"], "decision")),
          phase("Inspect behavior", task("checkout")),
          phase("Check timing", task("timing")),
          phase("Develop design", task("design", ["checkout"], "design")),
        ],
        coverage: ["The chosen design accounts for checkout behavior and timing."],
      });
    }
    started.add(call.phase!);
    if (call.phase === "Check timing") {
      await independent;
      timingFinished = true;
      return "timing evidence";
    }
    if (call.phase === "Inspect behavior") return "checkout evidence";
    if (call.phase === "Develop design") {
      const timingStillRunning = started.has("Check timing") && !timingFinished;
      releaseIndependent();
      return timingStillRunning && call.prompt.includes("checkout evidence") ? "design evidence" : null;
    }
    if (call.phase === "Choose approach") {
      return ["design evidence", "timing evidence"].every((item) => call.prompt.includes(item))
        ? "decision evidence" : null;
    }
    if (call.phase === "Verify") return review();
    if (call.phase === "Coverage") {
      return JSON.stringify({ checks: [{ supported: true, reason: "The decision uses both findings." }], omissions: "" });
    }
    return "Final answer";
  }, 8);

  assert.deepEqual(run.phases, [
    "Plan", "Inspect behavior", "Check timing", "Develop design", "Choose approach", "Verify", "Coverage", "Synthesize",
  ]);
  assert.equal(run.agentCount, 8);
  assert.equal(run.result, "Final answer");
  const calls = new Map(run.calls.map((call) => [call.phase, call]));
  for (const [name, { options }] of calls) {
    const decides = name === "Plan" || name === "Choose approach";
    assert.equal(options.model, decides ? "gpt-6.3-astra" : "gpt-6.2-sol", name);
    assert.equal(options.effort, "medium", name);
  }
  assert.match(calls.get("Verify")!.prompt, /decision evidence/);
  assert.match(calls.get("Synthesize")!.prompt, /Independent review/);
});

test("failed dependencies skip downstream calls while preserving independent results", async () => {
  const run = await ask((call) => {
    if (call.phase === "Plan") {
      return plan(
        phase("Inspect paths", task("checkout"), task("receipts")),
        phase("Analyze results", task("design", ["checkout"], "design"), task("followup", ["design"])),
      );
    }
    if (call.options.label?.includes("checkout")) throw new Error("missing fixture");
    if (call.phase === "Verify") return review();
    if (call.phase === "Synthesize") return "Receipt evidence supports the answer";
    return "receipt evidence";
  }, 7);

  assert.equal(run.agentCount, 5);
  assert.equal(run.failures.length, 1);
  assert.equal(run.calls.some((call) => call.phase === "Analyze results"), false);
  const verification = run.calls.find((call) => call.phase === "Verify")!;
  assert.match(verification.prompt, /receipt evidence/);
  assert.match(verification.prompt, /"status":"skipped"/);
  for (const id of ["checkout", "design", "followup"]) assert.match(run.result, new RegExp(id));
  assert.match(run.result, /Receipt evidence supports the answer/);
});

test("malformed, cyclic and over-budget plans use the bounded legacy fallback", async () => {
  for (const [proposed, reason, budget = 6] of [
    ['{"phases":', /invalid JSON/i],
    [plan(phase("Find sources", task("a", ["b"]), task("b", ["a"]))), /cycle/i],
    [plan(phase("Find sources", task("a", ["missing"]))), /unknown dependency/i],
    [plan(phase("Find sources", task("a"), task("a"))), /duplicate task/i],
    [plan(phase("Find sources", task("a", [], "command"))), /kind/i],
    [JSON.stringify({ phases: [{ name: "Scan", tasks: [{ ...task("a"), command: "unexpected" }] }] }), /fields/i],
    [plan(phase("Find sources", task("a"), task("b"))), /budget/i, 4],
    [JSON.stringify({ phases: [{ name: "Oversize", tasks: [{ ...task("a"), question: "x".repeat(70_000) }] }] }), /size/i],
  ] as const) {
    const run = await ask((call) => call.phase === "Plan" ? proposed : "available evidence", budget);
    assert.equal(run.agentCount, Math.min(budget, 5));
    assert.deepEqual(run.phases, ["Plan", "Investigate", "Verify", "Synthesize"]);
    assert.match(run.logs.join(" "), reason);
  }
});

test("agent budgets validate only for ultra mode and include support calls", async () => {
  for (const invalid of [0, 3, 65, 4.5, "6", null]) {
    await assert.rejects(ask(() => "unused", invalid), /maxAgents.*4.*64/);
  }
  assert.equal((await ask(() => "Direct", 0, false)).agentCount, 1);
  const legacy = await ask((call) => call.phase === "Plan" ? '["a","b","c"]' : "available evidence", 4);
  assert.equal(legacy.agentCount, 4);
  const nodes = Array.from({ length: 61 }, (_, i) => task("task-" + (i + 1)));
  const maximum = await ask((call) => {
    if (call.phase === "Plan") return plan(phase("Collect evidence", ...nodes));
    if (call.phase === "Verify") return review();
    return "available evidence";
  }, 64);
  assert.equal(maximum.agentCount, 64);
  assert.equal(maximum.calls.filter((call) => call.phase === "Collect evidence").length, 61);
});

test("one targeted repair receives the requested gap and synthesis receives its new evidence", async () => {
  const handler: ScriptedAgentHandler = (call) => {
    if (call.phase === "Plan") return plan(phase("Find totals", task("totals"), task("currency")));
    if (call.phase === "Find totals") return call.options.label?.includes("totals") ? null : "currency evidence";
    if (call.phase === "Verify") return review({ taskId: "totals", question: "Find the rounding rule" });
    if (call.phase === "Repair") return call.prompt.includes("Find the rounding rule") ? "rounding evidence" : null;
    return "Use the documented rounding rule";
  };
  const recovered = await ask(handler);
  assert.equal(recovered.agentCount, 6);
  assert.deepEqual(recovered.phases, ["Plan", "Find totals", "Verify", "Repair", "Synthesize"]);
  assert.equal(recovered.calls.filter((call) => call.phase === "Repair").length, 1);
  assert.equal(recovered.calls.find((call) => call.phase === "Repair")!.options.provider, "codex");
  assert.match(recovered.calls.at(-1)!.prompt, /rounding evidence/);
  assert.match(recovered.result, /Use the documented rounding rule/);

  const exhausted = await ask(handler, 5);
  assert.equal(exhausted.agentCount, 5);
  assert.equal(exhausted.calls.some((call) => call.phase === "Repair"), false);
  assert.match(exhausted.result, /budget.*repair/i);

  const invalid = await ask((call) => call.phase === "Verify"
    ? review({ taskId: "unknown", question: "Find other evidence" })
    : handler(call));
  assert.equal(invalid.agentCount, 5);
  assert.match(invalid.logs.join(" "), /repair.*unknown/i);

  const unsuccessful = await ask((call) => call.phase === "Repair" ? null : handler(call));
  assert.equal(unsuccessful.agentCount, 6);
  assert.match(unsuccessful.result, /repair.*no evidence/i);

  const skipped = await ask((call) => call.phase === "Plan"
    ? plan(phase("Find totals", task("totals"), task("currency"), task("compare", ["totals"])))
    : handler(call));
  assert.equal(skipped.agentCount, 6);
  assert.equal(skipped.calls.filter((call) => call.phase === "Repair").length, 1);
  assert.match(skipped.result, /Skipped Investigate compare/);
});

test("invalid adaptive reviews leave investigation evidence unverified", async (t) => {
  const invalidReviews = [
    ["missing response", null],
    ["JSON null", "null"],
    ["JSON array", "[]"],
    ["JSON string", '"Verification passed"'],
    ["malformed JSON", '{"review":'],
    ["fenced empty object", "```json\n{}\n```"],
    ["fenced malformed JSON", '```json\n{"review":\n```'],
    ["empty review", '{"review":"  ","repair":null}'],
    ["unexpected property", '{"review":"Approved","repair":null,"__proto__":{"verified":true}}'],
    ["unexpected repair property", '{"review":"Approved","repair":{"taskId":"totals","question":"Check totals","command":"unexpected"}}'],
  ] as const;

  for (const [name, response] of invalidReviews) {
    await t.test(name, async () => {
      const run = await ask((call) => {
        if (call.phase === "Plan") return plan(phase("Find totals", task("totals")));
        if (call.phase === "Verify") return response;
        if (call.phase === "Synthesize") return "Totals are documented";
        return "total evidence";
      });

      assert.match(run.result, /unverified/i);
      assert.match(run.result, /Totals are documented/);
      assert.deepEqual(run.phases, ["Plan", "Find totals", "Verify", "Synthesize"]);
      const synthesis = run.calls.at(-1)!;
      assert.match(synthesis.prompt, /"review":null/);
      assert.match(synthesis.prompt, /total evidence/);
    });
  }
});

test("adaptive synthesis requires evidence from investigation or repair", async () => {
  for (const repair of [null, { taskId: "totals", question: "Find totals in the receipt" }]) {
    const phases: string[] = [];
    const run = ask((call) => {
      phases.push(call.phase!);
      if (call.phase === "Plan") return plan(phase("Find totals", task("totals")));
      if (call.phase === "Verify") return review(repair);
      if (call.phase === "Synthesize") return "An unsupported answer";
      return "  ";
    });

    await assert.rejects(run, /investigation produced no findings/i);
    assert.deepEqual(phases, ["Plan", "Find totals", "Verify", ...(repair ? ["Repair"] : [])]);
  }

  const recovered = await ask((call) => {
    if (call.phase === "Plan") return plan(phase("Find totals", task("totals")));
    if (call.phase === "Verify") return review({ taskId: "totals", question: "Find totals in the receipt" });
    if (call.phase === "Repair") return "receipt evidence";
    if (call.phase === "Synthesize") return "Use the receipt total";
    return null;
  });
  assert.deepEqual(recovered.phases, ["Plan", "Find totals", "Verify", "Repair", "Recheck", "Synthesize"]);
  assert.match(recovered.calls.find(call => call.phase === "Recheck")!.prompt, /receipt evidence/);
  assert.match(recovered.result, /remains unverified/);
  assert.match(recovered.calls.at(-1)!.prompt, /receipt evidence/);
  assert.match(recovered.result, /Use the receipt total/);
});
