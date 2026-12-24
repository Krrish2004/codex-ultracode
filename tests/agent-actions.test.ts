import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AgentControls, controlAgent, controlRun, openControl } from "../src/cli/control.js";
import { InMemoryWorkflowJournal, WorkflowAbortError, WorkflowController } from "../src/index.js";
import type { WorkflowAgentCall, WorkflowAgentMeta, WorkflowAgentRunner, WorkflowProgressEvent } from "../src/types.js";

const runId = "wf_agent_actions";
const meta = "export const meta = { name: 'agent_actions', description: 'Exercise individual agent controls' }\n";
const testOptions = { skip: process.platform === "win32", timeout: 8000 };

async function launch(
  t: TestContext,
  runner: WorkflowAgentRunner,
  body: string,
  waitUntilRunning: (signal: AbortSignal) => Promise<void> = async () => {},
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-agent-actions-"));
  const abort = new AbortController();
  const agentControls = new AgentControls();
  const journal = new InMemoryWorkflowJournal();
  const events: WorkflowProgressEvent[] = [];
  const controller = new WorkflowController({
    cwd, runner, journal, agentControls, signal: abort.signal,
    waitUntilRunning, agentMaxAttempts: 1, concurrency: 2,
    onProgress: (event) => events.push(event),
  });
  const output = controller.run({ script: meta + body, resumeFromRunId: runId });
  // Keep a failed workflow reportable while the test is waiting for a runner checkpoint.
  void output.catch(() => {});
  t.after(async () => {
    abort.abort();
    await output.catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, output, journal, events, agentControls, abort };
}

function checkpoint<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function requireSignal(signal?: AbortSignal): AbortSignal {
  assert.ok(signal);
  return signal;
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

test("stop affects only its target, discards its return value, and writes no cache entry", testOptions, async (t) => {
  const target = checkpoint<WorkflowAgentCall>();
  const sibling = checkpoint<AbortSignal>();
  const finishSibling = checkpoint<void>();
  const run = await launch(t, {
    async run(call, signal, onMeta) {
      if (call.prompt === "target") {
        target.resolve(call);
        await untilAborted(requireSignal(signal));
        onMeta?.({ sessionId: "late-stop" });
        return "discard me";
      }
      const siblingSignal = requireSignal(signal);
      sibling.resolve(siblingSignal);
      await Promise.race([finishSibling.promise, untilAborted(siblingSignal)]);
      return "sibling";
    },
  }, "return await parallel([() => agent('target'), () => agent('sibling')])");

  const [call, siblingSignal] = await Promise.all([target.promise, sibling.promise]);
  await assert.rejects(controlAgent(run.cwd, runId, 0, "stop"), /index/i);
  await assert.rejects(controlAgent(run.cwd, runId, 1.5, "stop"), /index/i);
  await assert.rejects(controlAgent(run.cwd, runId, call.index, "cancel" as "stop"), /action/i);
  assert.equal(run.agentControls.apply("wf_other", call.index, "stop"), false);
  assert.equal(run.agentControls.apply(runId, call.index, "stop"), true);
  assert.equal(run.agentControls.apply(runId, call.index, "restart"), false);
  assert.equal(siblingSignal.aborted, false);
  finishSibling.resolve();

  const output = await run.output;
  assert.deepEqual(output.result, [null, "sibling"]);
  assert.deepEqual(output.stats.failures, []);
  const states = run.events.flatMap((event) => event.type === "agent" && event.index === call.index ? [event.state] : []);
  assert.deepEqual(states, ["started", "skipped"]);
  assert.equal(run.journal.get(runId, call.cacheKey), undefined);
});

test("restart waits for cleanup and continue, retaining the original call and retry allowance", testOptions, async (t) => {
  const started = checkpoint<WorkflowAgentCall>();
  const aborted = checkpoint<void>();
  const cleanup = checkpoint<void>();
  const waiting = checkpoint<void>();
  const continued = checkpoint<void>();
  const sibling = checkpoint<AbortSignal>();
  const finishSibling = checkpoint<void>();
  let paused = false;
  const calls: WorkflowAgentCall[] = [];
  let oldMeta: ((meta: WorkflowAgentMeta) => void) | undefined;
  const run = await launch(t, {
    async run(call, signal, onMeta) {
      if (call.prompt === "sibling") {
        const siblingSignal = requireSignal(signal);
        sibling.resolve(siblingSignal);
        await Promise.race([finishSibling.promise, untilAborted(siblingSignal)]);
        return "sibling";
      }
      calls.push(call);
      if (calls.length === 1) {
        oldMeta = onMeta;
        onMeta?.({ backend: "first", sessionId: "first-session" });
        started.resolve(call);
        await untilAborted(requireSignal(signal));
        aborted.resolve();
        await cleanup.promise;
        throw new WorkflowAbortError();
      }
      assert.equal(requireSignal(signal).aborted, false);
      onMeta?.({ backend: "replacement", sessionId: "replacement-session" });
      oldMeta?.({ backend: "stale", sessionId: "stale-session" });
      return "restarted";
    },
  }, "return await parallel([() => agent('target', { label: 'target', phase: 'work' }), () => agent('sibling')])", async () => {
    if (paused) {
      waiting.resolve();
      await continued.promise;
    }
  });

  try {
    const [call, siblingSignal] = await Promise.all([started.promise, sibling.promise]);
    assert.equal(run.agentControls.apply(runId, call.index, "restart"), true);
    await aborted.promise;
    assert.equal(run.agentControls.apply(runId, call.index, "stop"), false);
    assert.equal(calls.length, 1);
    assert.equal(siblingSignal.aborted, false);
    paused = true;
    cleanup.resolve();
    await waiting.promise;
    assert.equal(calls.length, 1);
    paused = false;
    continued.resolve();
    finishSibling.resolve();

    const output = await run.output;
    assert.deepEqual(output.result, ["restarted", "sibling"]);
    assert.equal(output.stats.agentCount, 2);
    assert.deepEqual(output.stats.failures, []);
    assert.deepEqual(calls, [call, call]);
    assert.equal(run.journal.get(runId, call.cacheKey)?.sessionId, "replacement-session");
    assert.equal(run.events.some((event) => event.type === "agent" && event.sessionId === "stale-session"), false);
  } finally {
    cleanup.resolve();
    continued.resolve();
    finishSibling.resolve();
  }
});

test("workflow cancellation takes precedence over a pending restart", testOptions, async (t) => {
  const started = checkpoint<number>();
  const cleanup = checkpoint<void>();
  let attempts = 0;
  const run = await launch(t, {
    async run(call, signal) {
      attempts++;
      started.resolve(call.index);
      await untilAborted(requireSignal(signal));
      await cleanup.promise;
      throw new WorkflowAbortError();
    },
  }, "return await agent('target')");

  try {
    const index = await started.promise;
    assert.equal(run.agentControls.apply(runId, index, "restart"), true);
    run.abort.abort();
    assert.equal(run.agentControls.apply(runId, index, "stop"), false);
    cleanup.resolve();
    await assert.rejects(run.output, WorkflowAbortError);
    assert.equal(attempts, 1);
  } finally {
    cleanup.resolve();
  }
});

test("the private socket dispatches agent actions and rejects inactive or cancelling calls", testOptions, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-agent-socket-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const controls = new AgentControls();
  const abort = new AbortController();
  const control = await openControl(cwd, runId, () => abort.abort(), controls);
  try {
    const attempt = controls.begin(runId, Number.MAX_SAFE_INTEGER, abort.signal);
    await assert.rejects(controlAgent(cwd, runId, 1, "stop"), /active/i);
    await controlRun(cwd, runId, "pause");
    await controlAgent(cwd, runId, Number.MAX_SAFE_INTEGER, "restart");
    assert.equal(attempt.action, "restart");
    assert.equal(attempt.signal.aborted, true);
    attempt.finish();
    const atLimit = controls.begin(runId, 1, abort.signal, false);
    await assert.rejects(controlAgent(cwd, runId, 1, "restart"), /manual restart limit/i);
    assert.equal(atLimit.action, undefined);
    assert.equal(atLimit.signal.aborted, false);
    await controlAgent(cwd, runId, 1, "stop");
    assert.equal(atLimit.action, "stop");
    assert.equal(atLimit.signal.aborted, true);
    atLimit.finish();
    await controlRun(cwd, runId, "cancel");
    await assert.rejects(controlAgent(cwd, runId, 1, "stop"), /cancell/i);
  } finally {
    await control.close();
  }
});
