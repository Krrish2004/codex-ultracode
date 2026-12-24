import assert from "node:assert/strict";
import test from "node:test";
import { AgentControls } from "../src/cli/control.js";
import { WorkflowAbortError } from "../src/errors.js";
import { runWorkflow } from "../src/runtime.js";
import type { WorkflowJournalEntry, WorkflowProgressEvent } from "../src/types.js";

const meta = "export const meta = { name: 'budget_dispatch', description: 'Dispatch checks' }\n";
const testOptions = { timeout: 5_000 };

function checkpoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("queued calls skip after budget exhaustion and started siblings still journal", testOptions, async () => {
  const queued = checkpoint();
  const siblingStarted = checkpoint();
  const finishSibling = checkpoint();
  const started: string[] = [];
  const entries: WorkflowJournalEntry[] = [];
  const events: WorkflowProgressEvent[] = [];

  const output = await runWorkflow(meta + `
const pending = parallel(['first', 'sibling', 'queued'].map(prompt => () => agent(prompt)))
log('queued')
return { results: await pending, spent: budget.spent() }
`, {
    concurrency: 2,
    tokenBudget: 10,
    journal: { get: () => undefined, put: (entry) => { entries.push(entry); } },
    onProgress(event) {
      events.push(event);
      if (event.type === "log" && event.message === "queued") queued.resolve();
      if (event.type === "agent" && event.index === 3 && event.state === "skipped") finishSibling.resolve();
    },
    runner: {
      async run(call, signal, onMeta) {
        started.push(call.prompt);
        if (call.prompt === "first") {
          await Promise.all([queued.promise, siblingStarted.promise]);
        } else if (call.prompt === "sibling") {
          siblingStarted.resolve();
          await finishSibling.promise;
          assert.equal(signal?.aborted, false);
        } else {
          finishSibling.resolve();
        }
        onMeta?.({ outputTokens: 10 });
        return call.prompt;
      },
    },
  });

  assert.deepEqual(started, ["first", "sibling"]);
  assert.deepEqual(output.result, { results: ["first", "sibling", null], spent: 20 });
  assert.deepEqual(entries.map((entry) => entry.prompt), ["first", "sibling"]);
  assert.deepEqual(output.failures, []);
  assert.ok(output.logs.some((line) => /skipped.*token budget exhausted/.test(line)));
  assert.ok(events.some((event) => event.type === "agent" && event.index === 3 && event.state === "skipped"));
});

test("spending while an attempt is paused is checked when dispatch resumes", testOptions, async () => {
  const enteredRunner = checkpoint();
  const waitingForContinue = checkpoint();
  const continued = checkpoint();
  let paused = false;
  let lookups = 0;
  const started: string[] = [];

  const output = await runWorkflow(meta + "return parallel([() => agent('first'), () => agent('paused')])", {
    concurrency: 2,
    tokenBudget: 10,
    async waitUntilRunning() {
      if (!paused) return;
      waitingForContinue.resolve();
      await continued.promise;
    },
    journal: {
      async get() {
        if (++lookups === 2) {
          await enteredRunner.promise;
          paused = true;
        }
        return undefined;
      },
      put() {
        paused = false;
        continued.resolve();
      },
    },
    runner: {
      async run(call, _signal, onMeta) {
        started.push(call.prompt);
        if (call.prompt === "first") {
          enteredRunner.resolve();
          await waitingForContinue.promise;
        }
        onMeta?.({ outputTokens: 10 });
        return call.prompt;
      },
    },
  });

  assert.deepEqual(started, ["first"]);
  assert.deepEqual(output.result, ["first", null]);
});

test("a validation failure that spends the remaining budget prevents an automatic retry", testOptions, async () => {
  let attempts = 0;
  const output = await runWorkflow(meta + `
const result = await agent('invalid', { schema: { type: 'object' } })
return { result, spent: budget.spent() }
`, {
    tokenBudget: 10,
    agentMaxAttempts: 2,
    runner: {
      async run(_call, _signal, onMeta) {
        attempts++;
        onMeta?.({ outputTokens: 10 });
        return "invalid JSON";
      },
    },
  });

  assert.equal(attempts, 1);
  assert.deepEqual(output.result, { result: null, spent: 10 });
  assert.ok(output.logs.some((line) => /skipped.*token budget exhausted/.test(line)));
});

test("a manual restart rechecks spending from the interrupted attempt", testOptions, async () => {
  const agentControls = new AgentControls();
  let attempts = 0;
  const output = await runWorkflow(meta + "return await agent('restart')", {
    tokenBudget: 10,
    agentControls,
    runner: {
      async run(call, _signal, onMeta) {
        attempts++;
        if (attempts === 1) {
          onMeta?.({ outputTokens: 10 });
          assert.ok(agentControls.apply(call.runId, call.index, "restart"));
          throw new WorkflowAbortError();
        }
        return "replacement";
      },
    },
  });

  assert.equal(attempts, 1);
  assert.equal(output.result, null);
  assert.ok(output.logs.some((line) => /skipped.*token budget exhausted/.test(line)));
});

test("the manual restart limit leaves the active attempt and its sibling running", testOptions, async () => {
  const agentControls = new AgentControls();
  const targetFinished = checkpoint();
  const siblingStarted = checkpoint();
  let attempts = 0;
  const output = await runWorkflow(meta + "return await parallel([() => agent('restart'), () => agent('sibling')])", {
    agentControls,
    agentMaxAttempts: 1,
    concurrency: 2,
    runner: {
      async run(call, signal) {
        if (call.prompt === "sibling") {
          siblingStarted.resolve();
          await targetFinished.promise;
          assert.equal(signal?.aborted, false);
          return "sibling";
        }
        await siblingStarted.promise;
        attempts++;
        if (attempts <= 3) {
          assert.equal(agentControls.apply(call.runId, call.index, "restart"), true);
          throw new WorkflowAbortError();
        }
        try {
          assert.equal(agentControls.apply(call.runId, call.index, "restart"), false);
          assert.equal(signal?.aborted, false);
          return "target";
        } finally {
          targetFinished.resolve();
        }
      },
    },
  });
  assert.equal(attempts, 4);
  assert.deepEqual(output.result, ["target", "sibling"]);
  assert.deepEqual(output.failures, []);
});

test("journal lookup receives a 1-based index for every call, including duplicate keys", testOptions, async () => {
  const keys: string[] = [];
  const indexes: (number | undefined)[] = [];
  const output = await runWorkflow(meta + "return parallel([() => agent('same'), () => agent('same')])", {
    concurrency: 1,
    journal: {
      get(runId, key, index?: number) {
        keys.push(key);
        indexes.push(index);
        return { runId, key, prompt: "same", options: {}, result: index, createdAt: 0 };
      },
      put() { assert.fail("cached calls should not write"); },
    },
    runner: { async run() { assert.fail("cached calls should not dispatch"); } },
  });

  assert.deepEqual(indexes, [1, 2]);
  assert.equal(keys[0], keys[1]);
  assert.deepEqual(output.result, [1, 2]);
  assert.equal(output.cacheHits, 2);
});

test("explicit concurrency supports 256 simultaneous calls and caps larger values", testOptions, async () => {
  const queued = checkpoint();
  const release = queued.promise.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  let active = 0;
  let peak = 0;
  const output = await runWorkflow(meta + `
const pending = parallel(Array.from({ length: 260 }, () => () => agent('item')))
log('queued')
return (await pending).length
`, {
    concurrency: 300,
    onProgress(event) {
      if (event.type === "log" && event.message === "queued") queued.resolve();
    },
    runner: {
      async run() {
        active++;
        peak = Math.max(peak, active);
        await release;
        active--;
        return "ok";
      },
    },
  });

  assert.equal(peak, 256);
  assert.equal(output.result, 260);
});
