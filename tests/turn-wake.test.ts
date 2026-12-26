import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ProjectMode } from "../src/cli/ultracode.js";
import { turnReminder, verifyNotice } from "../src/turn.js";
import { mailbox, wake } from "../src/cli/wake.js";
import { WorkflowMcpServer } from "../src/mcp/server.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "uc-"));
  const env = { CODEX_ULTRA_RUNTIME: root, CODEX_WORKFLOW_HOME: root, CODEX_THREAD_ID: randomUUID() };
  const before = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [k,v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(root, { recursive:true, force:true });
  });
  await writeFile(path.join(root, "project"), root);
  return root;
}

test("turn reminders survive compaction, expire on the next human turn and respect off", async t => {
  const root = await fixture(t);
  const mode = new ProjectMode(root, root);
  assert.equal(await turnReminder("submit", "find `ultracode`"), "");
  const notice = await turnReminder("submit", "ultracode confidential-text");
  assert.match(notice, /this turn only/);
  assert.doesNotMatch(notice, /confidential-text/);
  assert.match(await turnReminder("compact", ""), /this turn only/);
  assert.match(await turnReminder("submit", "unrelated"), /off/);
  await mode.setKeyword(false);
  assert.equal(await turnReminder("submit", "ultracode"), "");
  assert.match(await turnReminder("submit", "please use a workflow"), /this turn only/);
  await mode.change("on", true);
  assert.match(await turnReminder("submit", "check"), /enabled/);
  assert.match(await turnReminder("compact", ""), /remains enabled/);
  await mode.change("off", true);
  assert.match(await turnReminder("compact", ""), /off/);
});

test("detached MCP completion wakes the owning mailbox with only a validated run ID and state",
  {skip:process.platform === "win32",timeout:20000}, async t => {
  const root = await fixture(t);
  const threadId = process.env.CODEX_THREAD_ID!;
  const received: string[] = [];
  const listener = createServer({allowHalfOpen:true}, socket => {
    let msg="";
    socket.on("data", chunk => {msg+=chunk;});
    socket.on("end", () => { received.push(msg); socket.end("ok"); });
  });
  listener.listen(path.join(root, threadId + ".sock"));
  await once(listener, "listening");
  t.after(()=>{ listener.close(); });
  assert.equal(mailbox(randomUUID()), undefined);
  assert.equal(await wake("wf_abc","failed\ncommand"),false);
  assert.equal(await wake("../wf_abc","completed"),false);
  const server = new WorkflowMcpServer({cwd:root,version:"test",launch: async (args,opts) => {
    const { launchDetached } = await import("../src/cli/detach.js");
    return launchDetached(args,{...opts,cli:path.resolve("dist/cli.js"),env:{...opts.env,CODEX_WORKFLOW_FAKE_AGENT:"1"}});
  }});
  t.after(()=>server.close());
  const delivered = once(listener,"connection");
  const response = await server.handle({jsonrpc:"2.0",id:1,method:"tools/call",params:{
    name:"ask",_meta:{threadId},arguments:{task:"private task",parallel:false},
  }}) as any;
  const run = JSON.parse(response.result.content[0].text);
  assert.equal(run.completion,"mailbox");
  const [socket] = await delivered;
  if (!socket.destroyed) await once(socket,"close");
  assert.deepEqual(received,[run.runId+" completed"]);
  const record = JSON.parse(await readFile(path.join(root,"runs",run.runId+".json"),"utf8"));
  assert.equal(record.workflowSession,"thread:"+threadId);
  assert.ok(await verifyNotice(received[0]!));
  assert.equal(await verifyNotice(run.runId+" cancelled"), "");
  process.env.CODEX_THREAD_ID = randomUUID();
  assert.equal(await verifyNotice(received[0]!), "");
});
