import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ActivityReader } from "../src/cli/activity.js";
import type { AgentRow } from "../src/cli/snapshot.js";
import type { RunRecord } from "../src/run-store.js";

const sessionId = "019ecf4e-c120-7777-bbbb-abcd12345678";
const timestamp = Number.parseInt("019ecf4ec120", 16);
const run: RunRecord = { runId: "wf-test", name: "sample", startedAt: timestamp, source: "named", status: "running" };
const agent: AgentRow = { key: "agent", label: "scan", index: 1, state: "started", phase: "Review", sessionId, backend: "codex" };
const line = (payload: object, type = "response_item") => JSON.stringify({ type, payload }) + "\n";
const call = line({ type: "function_call", name: "exec_command", call_id: "first", arguments: { cmd: "private command" } });
const reply = line({ type: "function_call_output", call_id: "first", output: "private result" });

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), "workflow-tools-"));
  t.after(() => rm(base, { recursive:true, force:true }));
  const folder = path.join(base, new Date(timestamp).toISOString().slice(0, 10).replaceAll("-", "/"));
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, "rollout-2026-06-16T12-00-00-" + sessionId + ".jsonl");
  return { base, file, reader: new ActivityReader(base) };
}

test("tool activity omits arguments, results, reasoning, and search text while refreshing on append", async t => {
  const {file, reader} = await fixture(t);
  await writeFile(file, line({id: sessionId}, "session_meta") +
    line({type:"reasoning",summary:"private thoughts"}) + line({type:"message",content:"private text"}) +
    line({type:"web_search_call",status:"completed",action:{query:"private query"}}) + call);
  const first = await reader.read(run, agent);
  assert.deepEqual(first, ["Web search · completed", "exec_command · awaiting result"]);
  assert.equal(await reader.read(run, agent),first);
  await appendFile(file, reply + line({type:"token_count",info:{total_token_usage:{total_tokens:5678}}},"event_msg") + '{"incomplete":');
  assert.deepEqual(await reader.read(run, agent), ["Web search · completed", "exec_command · returned", "5,678 tokens"]);
});

test("fake, non-Codex, missing, invalid, mismatched and symlinked sessions return no activity", async t => {
  const {base,file,reader} = await fixture(t);
  await writeFile(file, line({id:"different"},"session_meta") + call);
  assert.deepEqual(await reader.read(run, agent), []);
  await writeFile(file, call);
  assert.deepEqual(await reader.read({...run, fakeAgent:true}, agent), []);
  assert.deepEqual(await reader.read(run, {...agent, backend:"gemini"}), []);
  assert.deepEqual(await reader.read(run, {...agent, sessionId:"../../escape"}), []);
  assert.deepEqual(await reader.read(run, {...agent, sessionId:""}), []);
  assert.deepEqual(await reader.read(run, {...agent, sessionId:sessionId.replace(/8$/, "0")}), []);
  await rm(file);
  await writeFile(path.join(base, "private"),call);
  await symlink(path.join(base, "private"),file);
  assert.deepEqual(await new ActivityReader(base).read(run, agent), []);
});

test("a resumed run locates the original rollout by UUID date and limits the recent tool list", async t => {
  const {file,reader} = await fixture(t);
  const tools = Array.from({length:9},(_,i)=>line({type:"custom_tool_call",name:"tool_"+i})).join("");
  await writeFile(file, line({id:sessionId},"session_meta") + line({type:"message",content:"x".repeat(1_000_000)}) + tools);
  const result = await reader.read({...run,startedAt:timestamp+864000000}, {...agent,state:"cached"});
  assert.equal(result.length, 6);
  assert.equal(result[0], "tool_3 · recorded");
  assert.equal(result.at(-1), "tool_8 · recorded");
});
