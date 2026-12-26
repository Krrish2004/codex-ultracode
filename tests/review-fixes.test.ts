import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Board, boardPath } from "../src/board.js";
import { composeScript } from "../src/cli/compose.js";
import { waitForRun } from "../src/cli/detach.js";
import { buildWorkflowResolver, InMemoryWorkflowJournal, runWorkflow, ScriptedAgentRunner, WorkflowRegistry } from "../src/index.js";
import { CodexSdkAgentRunner, flattenConfig } from "../src/runners/codex-sdk.js";
import type { AgentUsage, WorkflowAgentCall, WorkflowAgentRunner, WorkflowRunOptions } from "../src/types.js";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");
async function dir(t: TestContext): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "fixes-")));
  t.after(() => rm(made, { recursive: true, force: true }));
  return made;
}
const script = (body: string, name = "x") => `export const meta = { name: '${name}', description: 'd' }\n${body}`;
const run = (body: string, options: WorkflowRunOptions) => runWorkflow<any>(script(body), options);
const noServers = { configured: [], bundled: [] };
/** A Codex stand-in: `body` runs with `args`, `send(event)` and `done(total)`, which ends a turn with that session total. */
async function fakeCodex(folder: string, body: string): Promise<string> {
  const command = path.join(folder, "codex");
  await writeFile(command, `#!${process.execPath}
const fs = require("fs"), args = process.argv.slice(2), send = (event) => console.log(JSON.stringify(event));
const done = (total, text = "ok") => { send({ type: "item.completed", item: { id: "1", type: "agent_message", text } });
  send({ type: "turn.completed", usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: total / 10 } }); };
fs.appendFileSync(${JSON.stringify(path.join(folder, "log"))}, args.join(" ") + "\\n"); if (!args.includes("list")) fs.readFileSync(0);
${body}`);
  await chmod(command, 0o755);
  return command;
}

test("a fork that starts and then times out is not run again as a plain call", async (t) => {
  const folder = await dir(t);
  const command = await fakeCodex(folder, `if (args.includes("fork")) { send({ type: "thread.started", thread_id: "child" }); setTimeout(() => {}, 60000); }
else { send({ type: "thread.started", thread_id: "base" }); done(100); }`);
  const runner = new CodexSdkAgentRunner({ command, cwd: folder, agentTimeoutMs: 1500, mcpServers: noServers });
  const { result } = await run("return agent('edit', { context: 's', fork: true })", { runner, cwd: folder, agentMaxAttempts: 1 });
  assert.equal(result, null);
  assert.equal((await readFile(path.join(folder, "log"), "utf8")).trim().split("\n").length, 2, "one shared session and one fork");
});

test("usage of forks and corrections leaves out what their session already used", async (t) => {
  const folder = await dir(t);
  // Codex reports session totals: 1000 for the base, 1300 for its fork, 1350 after correcting that fork.
  const command = await fakeCodex(folder, `if (args.includes("fork")) { send({ type: "thread.started", thread_id: "child" }); done(1300, "not json"); }
else if (args.includes("resume")) { send({ type: "thread.started", thread_id: "child" }); done(1350, '{"v":1}'); }
else { send({ type: "thread.started", thread_id: "base" }); done(1000); }`);
  const runner = new CodexSdkAgentRunner({ command, cwd: folder, mcpServers: noServers });
  const { result, usage } = await run("return agent('a', { context: 's', fork: true, schema: { type: 'object', properties: { v: { type: 'number' } } } })", { runner, cwd: folder });
  assert.deepEqual(result, { v: 1 }); assert.equal(usage.input, 1350); assert.equal(usage.output, 135);
});

test("fork settings use the same TOML as the SDK", () => {
  assert.deepEqual(flattenConfig({ a: { b: [{ "x y": "v", n: 1 }], c: {} }, d: "s", e: undefined }), ['a.b=[{"x y" = "v", n = 1}]', "a.c={}", 'd="s"']);
});

test("usage covers failed attempts, failed runs and the runs before a resume", async (t) => {
  const totals: AgentUsage[] = [];
  const runner: WorkflowAgentRunner = { async run(_call, _signal, onMeta) {
    onMeta?.({ usage: { input: 100, cachedInput: 0, cacheWrite: 0, output: 5 } }); throw new Error("no"); } };
  await assert.rejects(run("await agent('a'); throw new Error('end')", { runner, agentMaxAttempts: 2, onUsage: (total) => totals.push(total) }));
  assert.equal(totals.at(-1)!.input, 200);
  const cwd = await dir(t), data = await dir(t);
  const command = await fakeCodex(cwd, `if (args.includes("list")) console.log("[]"); else { send({ type: "thread.started", thread_id: "t" }); done(100); }`);
  const env = { ...process.env, CODEX_WORKFLOW_HOME: data, CODEX_WORKFLOW_CODEX_COMMAND: command };
  const file = path.join(cwd, "w.js");
  const config = path.resolve("workflows/readonly.config.mjs");
  await writeFile(file, script("await agent('a'); return 'first'"));
  const { runId } = JSON.parse((await exec(process.execPath, [cli, "run", file, "--json", "--cwd", cwd, "--config", config], { env })).stdout);
  await writeFile(file, script("await agent('a'); await agent('b'); throw new Error('broken')"));
  await assert.rejects(exec(process.execPath, [cli, "resume", runId, "--json"], { env, cwd }));
  const { record, state } = await waitForRun(runId, { timeoutMs: 0, dataDir: data });
  assert.equal(state, "failed", "the earlier result must not look like the outcome of the resume");
  assert.match(record!.error!, /broken/); assert.equal(record!.result, undefined);
  assert.equal(record!.usage!.input, 200);
  await assert.rejects(exec(process.execPath, [cli, "wait", runId], { env }), (error: any) => error.code === 1);
});

test("a board that cannot open does not fail a run that handled it", async (t) => {
  const cwd = await dir(t), data = await dir(t), file = path.join(cwd, "w.js");
  const board = boardPath(data, cwd);
  await mkdir(path.dirname(board), { recursive: true }); await writeFile(board, "not a database ".repeat(100));
  await writeFile(file, script("try { await board.find({}) } catch { return 'handled' }"));
  const { stdout } = await exec(process.execPath, [cli, "run", file, "--json", "--cwd", cwd, "--config", path.resolve("workflows/readonly.config.mjs")],
    { env: { ...process.env, CODEX_WORKFLOW_HOME: data } });
  assert.equal(JSON.parse(stdout).result, "handled");
});

/** Notes contain the text each file had when the agent read it. */
function reader(cwd: string, prompts: string[], after?: () => Promise<void>): ScriptedAgentRunner {
  return new ScriptedAgentRunner(async (call) => {
    if (!call.options.schema) return call.sharedContext ?? "ok";
    prompts.push(call.prompt);
    const files = [];
    for (const name of ["a.ts", "b.ts"]) if (call.prompt.includes(name)) files.push({ path: name, notes: `${name}=${await readFile(path.join(cwd, name), "utf8")}` });
    await after?.();
    return { overview: "o", files };
  });
}
const PACK = "const c = await context({ name: 'c', files: ['*.ts'] })\n";

test("runs that share notes keep separate histories, however many calls they make", async (t) => {
  const cwd = await dir(t), contextDir = await dir(t);
  await writeFile(path.join(cwd, "a.ts"), "1"); await writeFile(path.join(cwd, "b.ts"), "1");
  const body = `const spec = { name: 'c', files: ['*.ts'] }\nfor (let i = 0; i < 45; i++) await context(spec)\nreturn agent('x', { context: await context(spec) })`;
  const journals = [new InMemoryWorkflowJournal(), new InMemoryWorkflowJournal()];
  // Neither run may save its notes before the other has asked, or the second would rightly reuse them.
  let asked = 0, release = () => {};
  const both = new Promise<void>((resolve) => { release = resolve; });
  const wait = () => { if (++asked === 2) release(); return both; };
  const go = (index: number) => { const runner = reader(cwd, [], wait); return run(body, { runner, cwd, contextDir, runId: `r${index}`, journal: journals[index]! }).then(() => runner.calls.length); };
  assert.deepEqual(await Promise.all([go(0), go(1)]), [2, 2]);
  assert.deepEqual([await go(0), await go(1)], [0, 0]);
});

test("a repeated reading asks about every file that has changed since, and edits during a reading are noticed", async (t) => {
  const cwd = await dir(t), contextDir = await dir(t);
  const write = (a: string, b: string) => Promise.all([writeFile(path.join(cwd, "a.ts"), a), writeFile(path.join(cwd, "b.ts"), b)]);
  const prompts: string[] = [];
  const go = (runId: string, journal = new InMemoryWorkflowJournal(), after?: () => Promise<void>) =>
    run(`${PACK}return agent('x', { context: c })`, { runner: reader(cwd, prompts, after), cwd, contextDir, runId, journal });
  await write("v1", "v1"); await go("one");
  await write("v2", "v1"); await go("two");
  await write("v2", "v2");
  // An empty journal stands for a resume whose earlier answers can no longer be used.
  const { result } = await go("two");
  assert.match(result, /a\.ts=v2/); assert.match(result, /b\.ts=v2/);
  const journal = new InMemoryWorkflowJournal(), count = prompts.length;
  await write("v3", "v2"); await go("three", journal, () => writeFile(path.join(cwd, "a.ts"), "v4"));
  assert.match((await go("four")).result, /a\.ts=v4/);
  assert.equal(prompts.length, count + 2);
});

test("context() started by a failed nested workflow is cancelled", async (t) => {
  const cwd = await dir(t); await writeFile(path.join(cwd, "a.ts"), "1");
  const registry = new WorkflowRegistry();
  registry.register(script("context({ name: 'c', files: ['a.ts'] }); await agent('quick'); throw new Error('broken')", "bad"), "built-in");
  let stopped = false, stoppedBeforeNext = false;
  const runner: WorkflowAgentRunner = { run: (call, signal) => {
    if (call.options.schema) return new Promise((_done, reject) => signal!.addEventListener("abort", () => { stopped = true; reject(new Error("aborted")); }));
    if (call.prompt === "next") stoppedBeforeNext = stopped;
    return new Promise((done) => setTimeout(done, 60, "ok"));
  } };
  await run("await parallel([() => workflow('bad')]); return agent('next')", { runner, cwd, resolveWorkflow: buildWorkflowResolver(registry) });
  assert.equal(stoppedBeforeNext, true);
});

test("replaced findings stay replaced after a resume, and unfinished tasks are listed first", async (t) => {
  const board = new Board(":memory:", { cwd: tmpdir(), author: "wf_1", allowChecks: true, repeats: true });
  t.after(() => board.close());
  const record = () => { const a = board.record({ text: "limit is 5", source: "s" }); board.record({ text: "limit is 3", source: "s", supersedes: a.id }); };
  record(); record();
  assert.deepEqual(board.find({}).map((item) => item.text), ["limit is 3"]);
  const old = board.record({ text: "old", source: "s" });
  board.record({ text: "limit is 3", source: "s", supersedes: old.id });
  assert.equal(board.find({}).length, 1);
  for (let i = 0; i < 101; i++) {
    board.addTask({ title: `t${i}` });
    if (i < 100) { const { task } = await board.complete({ token: board.claim()!.token, evidence: "e" }); board.review(task.id, true); }
  }
  assert.equal(board.tasks({})[0]!.title, "t100");
});

test("compose reports the tokens of every attempt", async () => {
  const good = script("return agent('x')", "g");
  let calls = 0;
  const runner: WorkflowAgentRunner = { async run(_call: WorkflowAgentCall, _signal, onMeta) {
    onMeta?.({ usage: { input: 1000, cachedInput: 0, cacheWrite: 0, output: 1 } }); return { script: calls++ ? good : "bad" }; } };
  assert.match((await composeScript("x", runner, process.cwd())).usage, /2,?000|2(\.0)?k/i);
});
