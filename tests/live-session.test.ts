import assert from "node:assert/strict";
import { test } from "node:test";
import type { Codex } from "@openai/codex-sdk";
import { CodexSdkAgentRunner } from "../src/runners/codex-sdk.js";
import type { WorkflowAgentCall, WorkflowAgentMeta } from "../src/types.js";

const call: WorkflowAgentCall = { runId: "wf-session", index: 1, prompt: "Read one file", cacheKey: "k", options: {} };

function runner(thread: object): CodexSdkAgentRunner {
  return new CodexSdkAgentRunner({ codex: { startThread: () => thread } as unknown as Codex });
}

test("live sessions announce the thread before completion, once, and report output usage at the end", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const thread = {
    id: null as string | null,
    async run() {
      this.id = "example";
      await pending;
      return { finalResponse: "done", usage: { output_tokens: 3 } };
    },
  };
  const events: WorkflowAgentMeta[] = [];
  let announce!: () => void;
  const started = new Promise<void>(resolve => { announce = resolve; });
  const attempt = runner(thread).run(call, undefined, meta => {
    events.push(meta);
    if (meta.sessionId) announce();
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([started, new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]);
    assert.deepEqual(events, [{backend:"codex"}, {sessionId:"example"}]);
  } finally {
    clearTimeout(timer);
    finish();
  }
  assert.equal(await attempt, "done");
  assert.deepEqual(events, [{backend:"codex"}, {sessionId:"example"}, {
    outputTokens: 3, usage: { input: 0, cachedInput: 0, cacheWrite: 0, output: 3 },
  }]);
});

test("a failed fast turn still links its session and preserves the backend error", async () => {
  const events: WorkflowAgentMeta[] = [];
  const thread = { id:"failed", run: async () => { throw new Error("turn failed"); } };
  await assert.rejects(runner(thread).run(call, undefined, meta => events.push(meta)), /turn failed/);
  assert.deepEqual(events, [{backend:"codex"},{sessionId:"failed"}]);
});

test("a finished turn without a session stops watching the thread", async () => {
  let reads = 0;
  const thread = { get id() { reads++; return null; }, run: async () => ({finalResponse:"ok"}) };
  await runner(thread).run(call, undefined, () => {});
  const before = reads;
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(reads, before);
});
