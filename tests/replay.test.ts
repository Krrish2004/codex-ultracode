import assert from "node:assert/strict";
import test from "node:test";
import { protectReplayWrites, replayJournal } from "../src/cli/replay.js";
import type { AgentCall, RunRecord } from "../src/run-store.js";
import type { WorkflowJournal, WorkflowJournalEntry } from "../src/types.js";

const record: RunRecord = {
  runId: "prior",
  name: "example",
  status: "completed",
  source: "inline",
  startedAt: 1,
};

function call(index: number, key: string, state: AgentCall["state"] = "completed"): AgentCall {
  return { index, key, label: `Agent ${index}`, state };
}

function entry(key: string, result: unknown = key, runId = record.runId): WorkflowJournalEntry {
  return { runId, key, prompt: key, options: {}, result, createdAt: 2 };
}

function memory(...entries: WorkflowJournalEntry[]): WorkflowJournal {
  const stored = new Map(entries.map(item => [`${item.runId}:${item.key}`, item]));
  return {
    get: (runId, key) => stored.get(`${runId}:${key}`),
    put: item => { stored.set(`${item.runId}:${item.key}`, item); },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

test("matches by dispatch ordinal when the manifest is unsorted", async () => {
  const first = entry("a");
  const second = entry("b");
  const base = memory(first, second);
  const divergences: number[] = [];
  const replay = replayJournal(base, {
    ...record, agentCalls: [call(2, "b", "cached"), call(1, "a")],
  }, index => divergences.push(index));

  assert.deepEqual(await replay.get(record.runId, "a", 1), first);
  assert.deepEqual(await replay.get(record.runId, "b", 2), second);
  assert.deepEqual(divergences, []);
});

test("moved and changed calls cut off the entire suffix, including newly written entries", async () => {
  const first = entry("a");
  for (const movedOrChanged of ["c", "new"]) {
    const base = memory(first, entry("b"), entry("c"));
    const divergences: number[] = [];
    const replay = replayJournal(base, {
      ...record, agentCalls: [call(1, "a"), call(2, "b"), call(3, "c")],
    }, index => divergences.push(index));

    assert.deepEqual(await replay.get(record.runId, "a", 1), first);
    assert.equal(await replay.get(record.runId, movedOrChanged, 2), undefined);
    const fresh = entry("c", "fresh");
    await replay.put(fresh);
    assert.equal(await replay.get(record.runId, "c", 3), undefined);
    assert.deepEqual(await base.get(record.runId, "c"), fresh);
    assert.deepEqual(divergences, [2]);
  }
});

test("started, failed and skipped calls close the prefix even if their key has an entry", async () => {
  for (const state of ["started", "failed", "skipped"] as const) {
    const replay = replayJournal(memory(entry("a"), entry("b")), {
      ...record, agentCalls: [call(1, "a", state), call(2, "b")],
    });
    assert.deepEqual(await Promise.all([
      replay.get(record.runId, "a", 1),
      replay.get(record.runId, "b", 2),
    ]), [undefined, undefined], state);
  }
});

test("missing ordinals in the manifest or requests do not block later requests", async () => {
  for (const missingRequest of [false, true]) {
    const first = entry("a");
    const base = memory(first, entry("b"), entry("c"));
    const divergences: number[] = [];
    const replay = replayJournal(base, {
      ...record,
      agentCalls: [call(3, "c"), call(1, "a"), ...(missingRequest ? [call(2, "b")] : [])],
    }, index => divergences.push(index));
    const firstGet = replay.get(record.runId, "a", 1);
    const gapGet = missingRequest ? undefined : replay.get(record.runId, "b", 2);
    const lastGet = replay.get(record.runId, "c", 3);
    assert.deepEqual(await Promise.all([firstGet, gapGet, lastGet]), [first, undefined, undefined]);
    assert.deepEqual(divergences, [2]);
  }
});

test("a later read cannot escape an earlier cache miss when reads finish out of order", async () => {
  const first = deferred<WorkflowJournalEntry | undefined>();
  const second = deferred<WorkflowJournalEntry>();
  const laterRead = deferred<void>();
  const base: WorkflowJournal = {
    async get(_runId, key) {
      if (key === "a") return first.promise;
      const item = await second.promise;
      laterRead.resolve();
      return item;
    },
    put: () => {},
  };
  const divergences: number[] = [];
  const replay = replayJournal(base, {
    ...record, agentCalls: [call(2, "b"), call(1, "a")],
  }, index => divergences.push(index));

  const earlier = replay.get(record.runId, "a", 1);
  const later = replay.get(record.runId, "b", 2);
  second.resolve(entry("b"));
  await laterRead.promise;
  first.resolve(undefined);

  assert.deepEqual(await Promise.all([earlier, later]), [undefined, undefined]);
  assert.deepEqual(divergences, [1]);
});

test("later divergence preserves an in-flight earlier cache hit", async () => {
  const first = deferred<WorkflowJournalEntry>();
  const base: WorkflowJournal = {
    get: () => first.promise,
    put: () => {},
  };
  const divergences: number[] = [];
  const replay = replayJournal(base, {
    ...record, agentCalls: [call(1, "a"), call(2, "b")],
  }, index => divergences.push(index));

  const earlier = replay.get(record.runId, "a", 1);
  const later = replay.get(record.runId, "changed", 2);
  first.resolve(entry("a"));

  assert.deepEqual(await Promise.all([earlier, later]), [entry("a"), undefined]);
  assert.deepEqual(divergences, [2]);
});

test("duplicate keys replay ordinal-specific results and sessions without modifying the base entry", async () => {
  const winner = { ...entry("same", null), backend: "codex", sessionId: "last" };
  const base = memory(winner);
  const replay = replayJournal(base, {
    ...record,
    agentCalls: [
      { ...call(1, "same"), resultOverride: {}, backend: "gemini", sessionId: "first" },
      { ...call(2, "same"), resultOverride: { value: false } },
      { ...call(3, "same"), backend: "codex", sessionId: "last" },
    ],
  });
  const results = await Promise.all([1, 2, 3].map(index => replay.get(record.runId, "same", index)));

  assert.deepEqual(results.map(item => item?.result), [undefined, false, null]);
  assert.deepEqual(results.map(item => item?.sessionId), ["first", undefined, "last"]);
  assert.deepEqual(results.map(item => item?.backend), ["gemini", undefined, "codex"]);
  assert.deepEqual(await base.get(record.runId, "same"), winner);
});

test("an override still requires its journal entry", async () => {
  const replay = replayJournal(memory(entry("b")), {
    ...record,
    agentCalls: [{ ...call(1, "a"), resultOverride: { value: "previous" } }, call(2, "b")],
  });
  assert.deepEqual(await Promise.all([
    replay.get(record.runId, "a", 1),
    replay.get(record.runId, "b", 2),
  ]), [undefined, undefined]);
});

test("legacy records without a manifest retain key-based replay; empty manifests do not", async () => {
  const cached = entry("a");
  const base = memory(cached);
  const divergences: number[] = [];
  const legacy = replayJournal(base, record, index => divergences.push(index));
  assert.deepEqual(await legacy.get(record.runId, "a"), cached);
  assert.deepEqual(await legacy.get(record.runId, "a", 2), cached);
  assert.equal(divergences.length, 0);

  const empty = replayJournal(base, { ...record, agentCalls: [] }, index => divergences.push(index));
  assert.equal(await empty.get(record.runId, "a", 1), undefined);
  assert.deepEqual(divergences, [1]);
});

test("failed and cancelled replays leave protected entries intact; successful replay publishes the new suffix", async () => {
  const previous = entry("same", "previous result");
  for (const outcome of ["failed", "cancelled", "completed"]) {
    const base = memory(previous);
    const staged = protectReplayWrites(base, { ...record, agentCalls: [call(1, "same")] });
    const replay = replayJournal(staged.journal, { ...record, agentCalls: [call(1, "same")] });
    assert.equal(await replay.get(record.runId, "moved", 1), undefined);
    assert.equal(await replay.get(record.runId, "same", 2), undefined);
    const moved = entry("moved");
    const changed = entry("same", "new result");
    await replay.put(moved);
    await replay.put(changed);
    assert.deepEqual(await base.get(record.runId, "moved"), moved);
    assert.deepEqual(await base.get(record.runId, "same"), previous);
    if (outcome === "completed") await staged.commit(error => assert.fail(String(error)));
    assert.deepEqual(await base.get(record.runId, "same"), outcome === "completed" ? changed : previous);
  }
});
