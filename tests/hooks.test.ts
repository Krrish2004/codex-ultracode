import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { InMemoryWorkflowJournal } from "../src/journal.js";
import { runWorkflow } from "../src/runtime.js";
import { CodexSdkAgentRunner } from "../src/runners/codex-sdk.js";

const meta = 'export const meta = { name:"checks", description:"checks" }\n';
const events = ["WorkflowStart", "WorkflowStop", "WorkflowError", "AgentStart", "AgentStop", "AgentError", "UsageLimit"];
async function setup(t: TestContext, reject = "") {
  const home = await mkdtemp(path.join(os.tmpdir(), "wf-hooks-"));
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const original = process.env[key];
  process.env[key] = home;
  t.after(async () => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    await rm(home, { recursive: true, force: true });
  });
  const dir = path.join(home, ".codex-workflow");
  await mkdir(dir, { mode: 0o700 });
  const file = path.join(dir, "hooks.json");
  const command = [process.execPath, "-e", `
    const fs = require("node:fs");
    const data = fs.readFileSync(0, "utf8");
    fs.appendFileSync("events", data);
    console.log("must not leak");
    if (JSON.parse(data).event === ${JSON.stringify(reject)}) process.exit(2);
  `];
  await writeFile(file, JSON.stringify(Object.fromEntries(events.map(event => [event, command]))), { mode: 0o600 });
  const read = async () => (await readFile(path.join(home, "events"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const project = path.join(home, "project");
  await mkdir(project);
  const cli = () => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", "run",
    path.join(project, "workflow.js"), "--cwd", project, "--json"], {
    env: { ...process.env, CODEX_WORKFLOW_FAKE_AGENT: "1", CODEX_WORKFLOW_HOME: project },
  });
  await writeFile(path.join(project, "workflow.js"), meta + 'return agent("private prompt")');
  return { file, read, project, cli };
}

test("CLI gate precedes provider loading and any workflow side effects", async t => {
  const { read, cli, project } = await setup(t, "WorkflowStart");
  await writeFile(path.join(project, "codex-workflow.config.mjs"), 'throw Error("unexpected import")');
  await assert.rejects(cli(), /WorkflowStart hook denied/);
  assert.deepEqual((await read()).map(e => e.event), ["WorkflowStart"]);
});

test("CLI owns a single lifecycle, ignores project hook files and isolates JSON output", async t => {
  const { read, cli, project } = await setup(t);
  await writeFile(path.join(project, "hooks.json"), "invalid");
  const { stdout } = await cli();
  const records = await read();
  assert.deepEqual(records.map(e => e.event), ["WorkflowStart", "AgentStart", "AgentStop", "WorkflowStop"]);
  assert.ok(records.every(e => e.runId === JSON.parse(stdout).runId));
  assert.doesNotMatch(JSON.stringify(records), /private prompt/);
});

test("agent veto is fatal even in parallel, before fork priming, with no retries", async t => {
  const { read } = await setup(t, "AgentStart");
  let called = 0;
  await assert.rejects(runWorkflow(meta + 'return parallel([() => agent("task", {context:"text", fork:true})])', {
    runner: { async run() { called++; }, async prime() { called++; return "session"; } },
  }), /AgentStart hook denied/);
  assert.equal(called, 0);
  assert.deepEqual((await read()).map(e => e.event), ["WorkflowStart", "AgentStart", "WorkflowError"]);
});

test("a retry and a failed observer never duplicate hooks or dispatch on replay", async t => {
  const { read } = await setup(t, "AgentStop");
  let runs = 0;
  const options = { runId: "same", journal: new InMemoryWorkflowJournal(),
    runner: { async run() { if (++runs === 1) throw Error("retry"); return "ok"; } } };
  const script = meta + 'return agent("task")';
  assert.equal((await runWorkflow(script, options)).result, "ok");
  assert.equal((await runWorkflow(script, options)).cacheHits, 1);
  assert.equal(runs, 2);
  assert.deepEqual((await read()).map(e => e.event),
    ["WorkflowStart", "AgentStart", "AgentStop", "WorkflowStop", "WorkflowStart", "WorkflowStop"]);
});

test("exhausted retries preserve null and report the agent error and usage limit once", async t => {
  const { read } = await setup(t);
  const output = await runWorkflow(meta + 'return agent("task")', {
    tokenBudget: 2, agentMaxAttempts: 2,
    runner: { async run(_call, _signal, onMeta) { onMeta?.({outputTokens: 1}); throw Error("bad output"); } },
  });
  assert.equal(output.result, null);
  const records = await read();
  assert.deepEqual(records.filter(e => e.event === "UsageLimit").map(e => e.kind), ["tokenBudget"]);
  assert.deepEqual(records.filter(e => e.event === "AgentError").map(e => e.status), ["failed"]);
  assert.equal(records.at(-1).status, "partial");
});

test("malformed policy fails closed before the workflow runs", async t => {
  const { file } = await setup(t);
  await writeFile(file, '{"WorkflowStart":["./untrusted"]}');
  await assert.rejects(runWorkflow(meta + 'return 42', { runner: { async run() {} } }), /Invalid .*hooks.json/);
});

test("cap refusal has a single notification even if the script catches it twice", async t => {
  const { read } = await setup(t);
  const result = await runWorkflow(meta + `
    await agent("first")
    for (let i = 0; i < 2; ++i) {
      try { await agent("over cap") } catch {}
    }
    return 1`, { maxAgents: 1, runner: { async run() { return "done"; } } });
  assert.equal(result.agentCount, 1);
  assert.deepEqual((await read()).filter(e => e.event === "UsageLimit").map(e => e.kind), ["maxAgents"]);
});

test("cancellation drains the agent error observer before the terminal workflow hook", async t => {
  const { read } = await setup(t);
  const controller = new AbortController();
  await assert.rejects(runWorkflow(meta + 'return agent("task")', {
    signal: controller.signal,
    runner: { async run() { controller.abort(); return "discard"; } },
  }), /aborted/i);
  const terminal = (await read()).slice(-2);
  assert.deepEqual(terminal.map(e => [e.event, e.status]), [["AgentError", "cancelled"], ["WorkflowError", "cancelled"]]);
});

test("an admitted workflow reports initialization errors", async t => {
  const { read } = await setup(t);
  await assert.rejects(runWorkflow(meta + 'return 1', {
    runner: { async run() {} }, agentSettings: { autoCompactTokens: 0 },
  }), /autoCompactTokens/);
  assert.deepEqual((await read()).map(e => e.event), ["WorkflowStart", "WorkflowError"]);
});

function throttledCodex(error: object, writable = false, responded = false) {
  let calls = 0;
  const codex = {
    startThread() {
      calls++;
      return { id: "session", async runStreamed() {
        return { events: (async function* () {
          if (responded) yield { type: "item.started" };
          if (calls === 1) yield { type: "turn.failed", error: { message: "private details", ...error } };
          else yield { type: "item.completed", item: { type: "agent_message", text: "ok" } };
        })() };
      } };
    },
  };
  const runner = new CodexSdkAgentRunner({
    codex: codex as unknown as import("@openai/codex-sdk").Codex,
    sandboxMode: writable ? "workspace-write" : "read-only", mcp: false, networkAccessEnabled: false,
  });
  return { runner, calls: () => calls };
}

test("a structured transient limit retries a restricted Codex call without replaying admission", async t => {
  const { read } = await setup(t);
  const { runner, calls } = throttledCodex({ code: "rate_limit_exceeded" });
  const output = await runWorkflow(meta + 'return agent("task")', { runner, agentMaxAttempts: 2 });
  assert.equal(output.result, "ok");
  assert.equal(calls(), 2);
  const records = await read();
  assert.deepEqual(records.map(e => e.event), ["WorkflowStart", "AgentStart", "UsageLimit", "AgentStop", "WorkflowStop"]);
  assert.equal(records[2].kind, "providerRateLimit");
  assert.equal(records[2].retry, true);
  assert.doesNotMatch(JSON.stringify(records), /private details/);
});

test("hard quota, provider refusal, long cooldown, writes, partial work and disabled retries prevent replay", async t => {
  const { read } = await setup(t);
  const cases = [
    { error: { status: 429, code: "insufficient_quota" } },
    { error: { status: 429, retryable: false } },
    { error: { status: 429, headers: { "retry-after": "60" } } },
    { error: { message: "Rate limit reached" }, writable: true },
    { error: { status: 429 }, responded: true },
    { error: { status: 429 }, attempts: 1 },
  ];
  for (const entry of cases) {
    const { runner, calls } = throttledCodex(entry.error, entry.writable, entry.responded);
    const output = await runWorkflow(meta + 'return agent("task")', { runner, agentMaxAttempts: entry.attempts ?? 3 });
    assert.equal(output.result, null);
    assert.equal(calls(), 1);
    assert.equal(output.failures[0]?.attempts, 1);
  }
  const limits = (await read()).filter(e => e.event === "UsageLimit");
  assert.equal(limits.length, cases.length);
  assert.equal(limits[0].kind, "providerQuota");
  assert.ok(limits.every(e => !e.retry));
});

test("provider limits during priming never fall back to a fresh agent", async t => {
  const { read } = await setup(t);
  let starts = 0;
  const output = await runWorkflow(meta + 'return agent("task", {context:"text", fork:true})', {
    runner: {
      async prime() { throw new Error("You've hit your usage limit"); },
      async run() { starts++; return "unexpected"; },
    },
  });
  assert.equal(starts, 0);
  assert.equal(output.failures[0]?.attempts, 1);
  assert.equal((await read()).find(e => e.event === "UsageLimit").kind, "providerQuota");
});

test("hook discovery rejects hard-linked policies and linked home subdirectories", async (t) => {
  const { file } = await setup(t);
  const dir = path.dirname(file);
  const alias = path.join(dir, "alias.json");
  await link(file, alias);
  const run = () => runWorkflow(meta + "return 42", { runner: { async run() {} } });
  await assert.rejects(run(), /Untrusted .*hooks.json/);
  await rm(alias);
  const relocated = dir + "-relocated";
  await rename(dir, relocated);
  await symlink(relocated, dir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(run(), /Untrusted .*hooks.json/);
});
