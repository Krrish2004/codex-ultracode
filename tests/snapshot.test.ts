import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SnapshotReader, observeCall, type AgentCall } from "../src/cli/snapshot.js";
import { FileWorkflowJournal } from "../src/journal.js";
import { FileRunStore, type RunRecord } from "../src/run-store.js";
import type { WorkflowProgressEvent } from "../src/types.js";
import { runEventsPath } from "../src/web/event-log.js";

const record: RunRecord = {
  runId: "wf_test", source: "named", name: "hello", status: "running",
  startedAt: 1000, declaredPhases: ["Read", "Verify"],
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "cw-snapshot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reader = new SnapshotReader(dir);
  const store = new FileRunStore(path.join(dir, "runs"));
  const journal = new FileWorkflowJournal(path.join(dir, "journal"));
  const log = runEventsPath(dir, record.runId);
  const line = (event: WorkflowProgressEvent) => JSON.stringify({ runId: record.runId, type: "progress", event }) + "\n";
  return { dir, reader, store, journal, log, line };
}

const start = {
  type: "agent", index: 1, key: "same", state: "started", phase: "Read",
  label: "first", prompt: "read me", options: { model: "fast", effort: "high" },
} as const;
const success = { type: "agent", index: 1, key: "same", label: "first", state: "completed", result: "OK" } as const;

test("snapshot reader tails live records, handles partial UTF-8 and keeps distinct duplicate calls", async (t) => {
  const { reader, store, log, line } = await fixture(t);
  assert.deepEqual(await reader.list(), []);
  assert.equal(await reader.load("absent"), undefined);
  await store.save(record);
  const text = Buffer.from(line({ type: "log", message: "café" }));
  const split = text.indexOf(0xc3) + 1;
  await writeFile(log, "broken\n" + line(start) + line({ ...start, backend: "codex", sessionId: "abc" }) +
    line({ ...start, index: 2 }) + line({ type: "phase", title: "Extra" }));
  await appendFile(log, text.subarray(0, split));
  const before = await reader.load(record.runId);
  assert.deepEqual(before?.logs, []);
  assert.deepEqual(before?.phases, ["Read", "Verify", "Extra"]);
  assert.deepEqual(before?.agents.map(a => a.state), ["started", "started"]);
  assert.equal(new Set(before?.agents.map(a => a.key)).size, 2);
  await appendFile(log, text.subarray(split));
  await appendFile(log, line(success) + line({ ...success, state: "cached", index: 2 }));
  const after = await reader.load(record.runId);
  assert.deepEqual(after?.logs, ["café"]);
  assert.deepEqual(after?.agents.map(a => a.state), ["completed", "cached"]);
  assert.deepEqual(after?.agents.map(a => a.key), before?.agents.map(a => a.key));
  assert.equal(after?.agents[0]?.model, "fast");
  assert.equal(after?.agents[0]?.effort, "high");
  assert.equal(after?.agents[0]?.prompt, "read me");
  assert.equal(after?.agents[0]?.phase, "Read");
  assert.equal(after?.agents[0]?.result, "OK");
  assert.equal(after?.agents[0]?.sessionId, "abc");
  assert.deepEqual(await reader.load(record.runId), after);
  assert.deepEqual(before?.logs, []);
});

test("a resumed run never shows the previous attempt's event log or old journal entries", async (t) => {
  const { reader, store, log, line, journal } = await fixture(t);
  const meta = (startedAt: number) => JSON.stringify({
    runId: record.runId, type: "run-meta", record: { ...record, startedAt },
  }) + "\n";
  await store.save(record);
  await journal.put({ key: "same", runId: record.runId, options: {}, prompt: "old", result: "v1", createdAt: 1010 });
  await writeFile(log, meta(record.startedAt) + line(start));
  assert.equal((await reader.load(record.runId))?.agents.length, 1);
  const resumed = { ...record, startedAt: 2000 };
  await store.save(resumed);
  assert.deepEqual((await reader.load(record.runId))?.agents, []);
  const oldFormat = { type: "agent", state: "started", key: "legacy", label: "agent" } as const;
  await writeFile(log, meta(resumed.startedAt) + line(oldFormat) + line({ ...oldFormat, state: "completed", result: true }));
  const snap = await reader.load(record.runId);
  assert.deepEqual(snap?.agents.map(a => a.result), [true]);
  await store.save({ ...resumed, status: "completed", agentCalls: [] });
  assert.deepEqual((await reader.load(record.runId))?.agents, []);
});

test("records keep one compact manifest entry per call, including failed and interrupted agents", async (t) => {
  const { reader, store, journal } = await fixture(t);
  const calls = new Map<number, AgentCall>();
  for (const event of [
    start, { ...success, model: "resolved", effort: "xhigh" },
    { ...start, index: 2 }, { ...success, index: 2, state: "cached" },
    { ...start, index: 3 }, { ...success, state: "failed", index: 3, error: "timeout" },
    { ...start, index: 4 }, { type: "log", message: "end" },
  ] as const) observeCall(calls, event);
  assert.equal(calls.size, 4);
  assert.equal("prompt" in calls.get(1)!, false);
  assert.equal("result" in calls.get(1)!, false);
  await journal.put({ key: "same", options: {}, prompt: "read me", result: "OK", runId: record.runId, createdAt: 1001 });
  await journal.put({ key: "stale", options: {}, prompt: "old", result: "old", runId: record.runId, createdAt: 900 });
  await store.save({ ...record, status: "cancelled", agentCalls: [...calls.values()] });
  const snap = await reader.load(record.runId);
  assert.deepEqual(snap?.agents.map(a => a.state), ["completed", "cached", "failed", "skipped"]);
  assert.deepEqual(snap?.agents.map(a => [a.model, a.effort]), [
    ["resolved", "xhigh"], ["fast", "high"], ["fast", "high"], ["fast", "high"],
  ]);
  assert.equal(new Set(snap?.agents.map(a => a.key)).size, 4);
  assert.equal(snap?.agents[1]?.result, "OK");
  assert.equal(snap?.agents[2]?.result, undefined);
  assert.equal(snap?.agents[2]?.error, "timeout");
  assert.equal(snap?.agents[2]?.prompt, "read me");
});

test("history preserves distinct results when parallel calls finish out of invocation order", async (t) => {
  const { reader, store, journal, log, line } = await fixture(t);
  const calls = new Map<number, AgentCall>();
  const events = [
    start, { ...start, index: 2 }, { ...start, index: 3 },
    { ...success, index: 2, result: { answer: 2 } },
    { ...success, result: { answer: 1 } },
    { ...success, index: 3, state: "cached", result: { answer: 2 } },
  ] as const;
  for (const event of events) observeCall(calls, event);
  const entry = { key: "same", options: {}, prompt: "read me", runId: record.runId, createdAt: 1001 };
  await journal.put({ ...entry, result: { answer: 2 } });
  await journal.put({ ...entry, result: { answer: 1 } });
  await store.save(record);
  await writeFile(log, events.map(line).join(""));
  const live = await reader.load(record.runId);
  assert.deepEqual(live?.agents.map(a => a.result), [{ answer: 1 }, { answer: 2 }, { answer: 2 }]);

  await store.save({ ...record, status: "completed", agentCalls: [...calls.values()] });
  const saved = await store.get(record.runId);
  assert.deepEqual(saved?.agentCalls?.map(a => a.resultOverride), [
    undefined, { value: { answer: 2 } }, { value: { answer: 2 } },
  ]);
  const history = await reader.load(record.runId);
  assert.deepEqual(history?.agents.map(a => a.result), live?.agents.map(a => a.result));
});

test("history keeps unique and equal results in the journal and preserves undefined collision results", async (t) => {
  const { reader, store, journal } = await fixture(t);
  const calls = new Map<number, AgentCall>();
  for (const event of [
    { ...success, result: undefined }, { ...success, index: 2, result: null },
    { ...success, key: "equal", index: 3, result: { a: 1, b: 2 } },
    { ...success, key: "equal", index: 4, result: { b: 2, a: 1 } },
    { ...success, key: "unique", index: 5, result: "OK" },
  ]) observeCall(calls, event);
  const entry = { options: {}, prompt: "read me", runId: record.runId, createdAt: 1001 };
  await journal.put({ ...entry, key: "same", result: null });
  await journal.put({ ...entry, key: "equal", result: { a: 1, b: 2 } });
  await journal.put({ ...entry, key: "unique", result: "OK" });
  await store.save({ ...record, status: "completed", agentCalls: [...calls.values()] });

  const saved = await store.get(record.runId);
  assert.deepEqual(saved?.agentCalls?.map(a => a.resultOverride), [{}, undefined, undefined, undefined, undefined]);
  const history = await reader.load(record.runId);
  assert.deepEqual(history?.agents.map(a => a.result), [undefined, null, { a: 1, b: 2 }, { a: 1, b: 2 }, "OK"]);
});

test("older records use the journal and failures, then refresh on resume, even for identical keys", async (t) => {
  const { reader, store, journal, log, line } = await fixture(t);
  await store.save({ ...record, status: "completed", phases: ["Read"], logs: ["old"], failures: [
    { key: "f", index: 1, label: "failure", phase: "Verify", error: "oops", attempts: 1 },
  ] });
  const entry = { runId: record.runId, key: "same", options: { label: "old", effort: "medium" },
    createdAt: 1100, prompt: "p", result: "v1" };
  await journal.put(entry);
  const history = await reader.load(record.runId);
  assert.deepEqual(history?.phases, ["Read", "Verify", "Other"]);
  assert.deepEqual(history?.logs, ["old"]);
  assert.deepEqual(history?.agents.map(a => a.state), ["failed", "completed"]);
  assert.equal(history?.agents[1]?.result, "v1");
  assert.equal(history?.agents[1]?.effort, "medium");
  await store.save({ ...record, startedAt: 2000 });
  await writeFile(log, line({ ...start, key: "new" }));
  assert.deepEqual((await reader.load(record.runId))?.agents.map(a => a.key), ["new"]);
  await writeFile(log, line({ type: "log", message: "newer" }));
  assert.deepEqual((await reader.load(record.runId))?.agents, []);
  await journal.put({ ...entry, result: "v2" });
  await store.save({ ...record, status: "completed", startedAt: 2000, cacheHits: 1 });
  const resumed = await reader.load(record.runId);
  assert.deepEqual(resumed?.logs, []);
  assert.equal(resumed?.agents[0]?.result, "v2");
  assert.equal(resumed?.agents[0]?.state, "cached");
  assert.equal((await reader.list())[0]?.status, "completed");
});

test("unsafe identifiers, malformed records, symlinks and foreign journal entries stay out of snapshots", async (t) => {
  const { reader, store, dir } = await fixture(t);
  for (const runId of ["", ".", "..", "bad/id", "../escape", "/tmp/root"]) {
    await store.save({ ...record, runId });
    assert.equal(await reader.load(runId), undefined);
  }
  await store.save({ ...record, status: "completed" });
  await writeFile(path.join(dir, "runs", "broken.json"), "{}");
  await writeFile(path.join(dir, "runs", "bad.json"), JSON.stringify({ ...record, runId: "bad", agentCalls: 1 }));
  await symlink(path.join(dir, "runs", "wf_test.json"), path.join(dir, "runs", "alias.json"));
  assert.deepEqual((await reader.list()).map(r => r.runId), [record.runId]);
  assert.equal(await reader.load("alias"), undefined);
  const journal = path.join(dir, "journal", record.runId);
  await mkdir(journal, { recursive: true });
  const outside = path.join(dir, "outside.json");
  const data = { runId: record.runId, key: "linked", options: {}, prompt: "hidden", result: "x", createdAt: 10 };
  await writeFile(outside, JSON.stringify(data));
  await symlink(outside, path.join(journal, "linked.json"));
  await writeFile(path.join(journal, "bad.json"), JSON.stringify({ ...data, runId: "foreign" }));
  await writeFile(path.join(journal, "truncated.json"), "{");
  assert.deepEqual((await reader.load(record.runId))?.agents, []);
});

test("agent duration uses the first start across session updates", () => {
  const calls = new Map<number, AgentCall>();
  observeCall(calls, { ...start, observedAt: 1000 });
  observeCall(calls, { ...start, observedAt: 1800, sessionId: "session" });
  observeCall(calls, { ...success, observedAt: 4000 });
  assert.equal(calls.get(1)?.durationMs, 3000);
});
