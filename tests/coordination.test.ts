import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Board, boardPath } from "../src/board.js";
import { extractTokenBudget, parseTokenBudget } from "../src/budget.js";
import { runBench } from "../src/cli/bench.js";
import { composeScript } from "../src/cli/compose.js";
import { openControl } from "../src/cli/control.js";
import { notifyFinished } from "../src/cli/detach.js";
import { buildRunnerResolver, loadProviderConfig, runWorkflow, ScriptedAgentRunner } from "../src/index.js";
import { serveMcp, WorkflowMcpServer } from "../src/mcp/server.js";
import { parseWorkflowScript } from "../src/parser.js";
import { assertStrictScript } from "../src/strict.js";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");
async function dir(t: TestContext): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "coord-")));
  t.after(() => rm(made, { recursive: true, force: true }));
  return made;
}
async function home(t: TestContext): Promise<string> {
  const made = await dir(t), prior = process.env.CODEX_WORKFLOW_HOME;
  process.env.CODEX_WORKFLOW_HOME = made;
  t.after(() => { if (prior === undefined) delete process.env.CODEX_WORKFLOW_HOME; else process.env.CODEX_WORKFLOW_HOME = prior; });
  return made;
}
function board(t: TestContext, options: Partial<ConstructorParameters<typeof Board>[1]> = {}, file = ":memory:"): Board {
  const made = new Board(file, { cwd: tmpdir(), author: "test", allowChecks: true, ...options });
  t.after(() => made.close());
  return made;
}
const node = (code: string) => [process.execPath, "-e", code];

test("findings keep their source, ignore repeats and hide replaced entries", (t) => {
  const b = board(t);
  const first = b.record({ text: "retries are 3", source: "a.ts:4", confidence: 0.9 });
  assert.equal(b.record({ text: "retries are 3", source: "a.ts:4" }).id, first.id);
  const next = b.record({ text: "retries are 5", source: "a.ts:9", kind: "decision", supersedes: first.id });
  assert.deepEqual(b.find().map((item) => item.id), [next.id]);
  assert.equal(b.find({ includeReplaced: true }).length, 2);
  assert.equal(b.find({ query: "%" }).length, 0, "wildcards are literal");
  assert.equal(b.find({ query: "'; DROP TABLE findings; --" }).length, 0);
  assert.equal(b.find({ kind: "finding" }).length, 0);
  assert.throws(() => b.record({ text: "x" }), /source is required/);
  assert.throws(() => b.record({ text: "x", source: "s", supersedes: first.id }), /already replaced/);
  assert.equal(b.find({ query: "x" }).length, 0, "a rejected entry is not kept");
});

test("claims respect dependencies, are exclusive across connections and expire", async (t) => {
  const file = path.join(await dir(t), "b.sqlite");
  let now = 1_000_000;
  const a = board(t, { now: () => now }, file), other = board(t, { now: () => now }, file);
  const one = a.addTask({ title: "one", maxAttempts: 2 });
  const two = a.addTask({ title: "two", dependsOn: [one.id] });
  assert.equal(a.addTask({ title: "one" }).id, one.id);
  assert.equal(two.ready, false);
  const claim = a.claim({ leaseSeconds: 10 })!;
  assert.equal(claim.id, one.id);
  assert.equal(other.claim(), null, "taken, and the next task is blocked");
  now += 9_000; a.renew({ token: claim.token, leaseSeconds: 10 });
  now += 9_000; assert.equal(other.claim(), null);
  now += 2_000;
  const again = other.claim({ leaseSeconds: 10 })!;
  assert.equal(again.attempts, 2);
  await assert.rejects(a.complete({ token: claim.token, evidence: "late" }), /expired or is not valid/);
  now += 11_000;
  assert.equal(a.tasks()[0]!.status, "failed", "attempts are limited");
  assert.equal(a.review(one.id, false).status, "open");
  assert.throws(() => a.addTask({ title: "x", dependsOn: [99] }), /does not exist/);
});

test("a task closes only when its check passes", async (t) => {
  const cwd = await dir(t), b = board(t, { cwd });
  b.addTask({ title: "checked", check: node("process.exit(require('fs').existsSync('ok') ? 0 : 4)") });
  const next = b.addTask({ title: "after", dependsOn: [1] });
  const failed = await b.complete({ token: b.claim()!.token, evidence: "I promise it works" });
  assert.equal(failed.task.status, "open"); assert.match(failed.task.evidence!, /exit code 4/);
  await writeFile(path.join(cwd, "ok"), "");
  assert.equal((await b.complete({ token: b.claim()!.token })).task.status, "done");
  const manual = b.claim()!;
  assert.equal(manual.id, next.id);
  await assert.rejects(b.complete({ token: manual.token }), /evidence is required/);
  assert.equal((await b.complete({ token: manual.token, evidence: "see log" })).task.status, "submitted");
  assert.equal(b.review(next.id, true).status, "done");
});

test("scripts can use the board, and restricted boards cannot define or run checks", async (t) => {
  const file = path.join(await dir(t), "b.sqlite");
  const b = board(t, {}, file), limited = board(t, { allowChecks: false, runChecks: false }, file);
  const { result } = await runWorkflow<any>(`export const meta = { name: 'b', description: 'b' }
await board.record({ text: 'fact', source: 'x' }); await board.addTask({ title: 't' })
const job = await board.claim({ owner: 'me' })
return [(await board.find({})).length, job.owner, (await board.complete({ token: job.token, evidence: 'e' })).task.status]`,
  { runner: new ScriptedAgentRunner(() => ""), board: (action, payload) => b.call(action, payload) });
  assert.deepEqual(result, [1, "me", "submitted"]);
  assert.throws(() => limited.addTask({ title: "bad", check: ["true"] }), /only be set from the command line/);
  b.addTask({ title: "host check", check: ["true"] });
  await assert.rejects(limited.complete({ token: limited.claim()!.token }), /may not run here/);
});

test("budgets accept plain words without misreading ordinary text", () => {
  assert.deepEqual(["500k", "+1.5m", "2000"].map(parseTokenBudget), [500_000, 1_500_000, 2000]);
  for (const bad of ["0", "-5", "5x", "", "1e3"]) assert.throws(() => parseTokenBudget(bad), /--budget must be/);
  assert.deepEqual(extractTokenBudget("audit the API +500k"), { task: "audit the API", budget: "500k" });
  assert.deepEqual(extractTokenBudget("+1.5M: audit the API"), { task: "audit the API", budget: "1.5M" });
  for (const same of ["why did we gain +5k users today", "add +500 to x", "C+5kb"]) assert.deepEqual(extractTokenBudget(same), { task: same });
});

test("compose returns only a valid strict script and explains rejections to the agent", async () => {
  const good = "export const meta = { name: 'g', description: 'd' }\nreturn agent('x')";
  const prompts: string[] = [];
  const replies = ["not a script", `${good} + Date.now()`, good];
  const runner = new ScriptedAgentRunner((call) => { prompts.push(call.prompt); return { script: replies[prompts.length - 1] }; });
  const { config } = await loadProviderConfig(fileURLToPath(new URL("../workflows/readonly.config.mjs", import.meta.url)));
  const resolve = buildRunnerResolver(config, { forProvider: () => runner });
  assert.equal((await composeScript("do it", resolve, process.cwd(), undefined, {})).script, good);
  for (const { options } of runner.calls) {
    assert.equal(options.provider, "codex");
    assert.equal(options.model, "gpt-6.2-sol");
    assert.equal(options.effort, "medium");
  }
  assert.match(prompts[2]!, /rejected: strict mode does not allow Date\.now/);
  const overrideRunner = new ScriptedAgentRunner(() => ({ script: good }));
  const overrideResolve = buildRunnerResolver(config, { forProvider: () => overrideRunner });
  await composeScript("do it", overrideResolve, process.cwd(), undefined, {
    all: { model: "gpt-6.3-astra", effort: "high" },
  });
  const { options } = overrideRunner.calls[0]!;
  assert.equal(options.provider, "codex");
  assert.equal(options.model, "gpt-6.3-astra");
  assert.equal(options.effort, "high");
  await assert.rejects(composeScript("x", new ScriptedAgentRunner(() => ({ script: "bad" })), process.cwd()), /no valid script after 3/);
});

test("compose CLI uses the verify provider in custom configs", { skip: process.platform === "win32" }, async (t) => {
  const cwd = await dir(t);
  const fakeGemini = path.join(cwd, "fake-gemini.cjs");
  await writeFile(fakeGemini, `#!/usr/bin/env node
require("node:fs").readFileSync(0, "utf8");
const model = process.argv[process.argv.indexOf("--model") + 1];
const script = "export const meta = { name: '" + model + "', description: 'test' }\\nreturn 1";
console.log(JSON.stringify({ response: JSON.stringify({ script }) }));
`);
  await chmod(fakeGemini, 0o755);
  const verify = { backend: "gemini", model: "custom-verify", geminiCommand: fakeGemini, yolo: false };
  const codex = { ...verify, model: "custom-codex" };
  const config = path.join(cwd, "custom.config.mjs");
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_WORKFLOW_HOME: path.join(cwd, "data") };
  delete env.CODEX_WORKFLOW_FAKE_AGENT;
  for (const providers of [{ verify }, { verify, codex }]) {
    await writeFile(config, `export default ${JSON.stringify({ providers })}`);
    const { stdout } = await exec(process.execPath, [
      cli, "compose", "--config", config, "--cwd", cwd, "--json", "--", "Draft a workflow",
    ], { env });
    const { scriptPath } = JSON.parse(stdout) as { scriptPath: string };
    assert.equal(parseWorkflowScript(await readFile(scriptPath, "utf8")).meta.name, "custom-verify");
  }
});

test("the example in the authoring guide is valid and runs", async () => {
  const guide = await readFile("docs/authoring.md", "utf8");
  const script = /```js\n([\s\S]*?)```/.exec(guide)![1]!;
  parseWorkflowScript(script); assertStrictScript(script);
  const runner = new ScriptedAgentRunner((call) => {
    if (call.options.label?.startsWith("Build context")) return { overview: "o", files: [] };
    return call.phase === "Verify" ? { refuted: false, reason: "" } : { bugs: ["b"] };
  });
  const cwd = await mkdtemp(path.join(tmpdir(), "guide-"));
  try {
    await mkdir(path.join(cwd, "src/routes"), { recursive: true });
    await writeFile(path.join(cwd, "src/routes/a.ts"), ""); await writeFile(path.join(cwd, "src/auth.ts"), "");
    const { result } = await runWorkflow<any>(script, { runner, cwd, args: { files: ["a", "b"] }, strict: true });
    assert.equal(result.confirmed.length, 2); assert.deepEqual(result.failed, []);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("bench scores each mode against known answers", async () => {
  const rows = await runBench((cwd) => ({
    async run(call, _signal, onMeta) {
      onMeta?.({ sessionId: "s", outputTokens: 1, usage: { input: 10, cachedInput: 0, cacheWrite: 0, output: 1 } });
      if (call.options.label?.startsWith("Build context")) return { overview: "o", files: [{ path: "module1.mjs", notes: "n" }] };
      const [, own, next] = /from (\S+) and limit = LIMIT from (\S+?)\. /.exec(call.prompt)!;
      const [, a, b] = /x \* (\d+) \+ (\d+)/.exec(await readFile(path.join(cwd, own!), "utf8"))!;
      return { value: 7 * Number(a) + Number(b), limit: call.forkFrom ? 0 : Number(/LIMIT = (\d+)/.exec(await readFile(path.join(cwd, next!), "utf8"))![1]) };
    },
    async prime() { return "base"; },
  }));
  assert.deepEqual(rows.map((row) => [row.mode, row.correct, row.calls]), [["fresh", 6, 6], ["pack", 6, 7], ["fork", 0, 7]]);
  assert.equal(rows[0]!.usage.input, 60);
});

test("MCP exposes safe defaults and widens them only by option", async (t) => {
  await home(t);
  const cwd = await dir(t), launched: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  await mkdir(path.join(cwd, ".claude/workflows"), { recursive: true });
  await writeFile(path.join(cwd, ".claude/workflows/local.js"), "export const meta = { name: 'local', description: 'd' }\nreturn 1");
  const launch = async (args: string[], options: { env: NodeJS.ProcessEnv }) => { launched.push({ args, env: options.env }); return { runId: "wf_x", pid: 1, log: "" }; };
  const server = (options = {}) => { const made = new WorkflowMcpServer({ cwd, version: "1", launch, ...options }); t.after(() => made.close()); return made; };
  const call = async (s: WorkflowMcpServer, name: string, args: object = {}) => {
    const { result, error } = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args as Record<string, unknown> } }) as any;
    return error ? { error: error.message } : result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  const safe = server();
  assert.equal((await call(safe, "ask", { task: "--config evil +200k", size: "large", design: true, concurrency: 5 })).runId, "wf_x");
  assert.deepEqual(launched[0]!.args.slice(-3), ["--budget=200000", "--", "--config evil"]);
  assert.deepEqual(launched[0]!.args.slice(3, 6), ["--design", "--size=large", "--concurrency=5"]);
  assert.match((await call(safe, "ask", { task: "test", concurrency: 0 })).error, /concurrency/);
  assert.equal(launched[0]!.env.CODEX_WORKFLOW_BOARD_CHECKS, "0");
  assert.ok(!(await call(safe, "list_workflows")).some((item: any) => item.name === "local"));
  assert.match((await call(safe, "run_workflow", { name: "local" })).error, /no workflow named/);
  assert.match((await call(safe, "run_workflow", { script: "x" })).error, /unknown argument: script/);
  assert.match((await call(safe, "add_task", { title: "t", check: ["rm"] })).error, /unknown argument: check/);
  assert.match((await call(safe, "constructor")).error, /Unknown tool/);
  assert.match((await call(safe, "workflow_status", { runId: "../../etc" })).error, /no such run/);
  const open = server({ allowScripts: true });
  assert.equal((await call(open, "run_workflow", { name: "local", args: { a: 1 } })).runId, "wf_x");
  assert.ok(launched[1]!.args.includes("--config"));
  assert.match((await call(open, "run_workflow", { script: "export const meta = { name: 'a', description: 'b' }\nreturn process.env" })).error, /strict mode/);
  await call(safe, "record_finding", { text: "shared", source: "s" });
  assert.equal((await call(open, "find_findings", { query: "shar" }))[0].author, "mcp");
});

test("MCP speaks newline-delimited JSON-RPC", async (t) => {
  await home(t);
  const input = new PassThrough(), output = new PassThrough();
  let text = ""; output.on("data", (chunk) => { text += chunk; });
  const serving = serveMcp({ cwd: await dir(t), version: "9" }, input, output);
  input.end(["{bad", '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":2,"method":"tools/list"}', '{"jsonrpc":"2.0","id":3,"method":"nope"}'].join("\n"));
  await serving;
  const replies = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies.length, 4);
  assert.equal(replies.find((item) => item.id === null).error.code, -32700);
  assert.equal(replies.find((item) => item.id === 1).result.protocolVersion, "2024-11-05");
  assert.ok(replies.find((item) => item.id === 2).result.tools.length >= 12);
  assert.equal(replies.find((item) => item.id === 3).error.code, -32601);
});

test("the CLI runs in the background, waits, and reports a dead run", async (t) => {
  const data = await dir(t), cwd = await dir(t);
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd, env: { ...process.env, CODEX_WORKFLOW_HOME: data, CODEX_WORKFLOW_FAKE_AGENT: "1", PATH: `${cwd}:${process.env.PATH}` } });
  // Stands in for the desktop notifier so the test does not raise real notices.
  await writeFile(path.join(cwd, "notify-send"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(path.join(cwd, "notice"))}\n`);
  await chmod(path.join(cwd, "notify-send"), 0o755);
  await writeFile(path.join(cwd, "w.js"), "export const meta = { name: 'w', description: 'd' }\nawait agent('a')\nreturn { spent: budget.total }");
  const started = JSON.parse((await run("run", "w.js", "--detach", "--json", "--budget", "2k")).stdout);
  const waited = JSON.parse((await run("wait", started.runId, "--json", "--timeout", "30")).stdout);
  assert.deepEqual([waited.state, waited.result], ["completed", { spent: 2000 }]);
  if (process.platform === "linux") {
    for (let i = 0; i < 50 && !(await readFile(path.join(cwd, "notice"), "utf8").catch(() => "")); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(await readFile(path.join(cwd, "notice"), "utf8"), /Workflow completed[\s\S]*wf_/);
  } else {
    await assert.rejects(readFile(path.join(cwd, "notice")), { code: "ENOENT" });
  }
  await assert.rejects(run("run", "missing.js", "--detach"), /not found/);
  await writeFile(path.join(data, "runs", "wf_dead.json"), JSON.stringify({ runId: "wf_dead", name: "d", status: "running", source: "inline", startedAt: 1 }));
  await assert.rejects(run("wait", "wf_dead"), (error: any) => error.code === 1 && /interrupted/.test(error.stdout));
  await notifyFinished("n", "id", "completed", path.join(cwd, "missing-notifier"));
});

test("the CLI manages the board and task queue", async (t) => {
  const data = await dir(t), cwd = await dir(t);
  const run = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cli, ...args, "--json"], { cwd, env: { ...process.env, CODEX_WORKFLOW_HOME: data } })).stdout);
  await run("board", "add", "uses sqlite", "--source", "board.ts", "--kind", "decision");
  assert.equal((await run("board", "sqlite"))[0].kind, "decision");
  await run("tasks", "add", "first", "--check", JSON.stringify(node("process.exit(0)")));
  await run("tasks", "add", "second", "--after", "1");
  const { token } = await run("tasks", "claim");
  assert.equal((await run("tasks", "complete", token)).task.status, "done");
  assert.equal((await run("tasks"))[0].ready, true);
  assert.ok(boardPath(data, cwd).startsWith(path.join(data, "boards")));
});

test("MCP dispatch controls use project ownership and acknowledge the actual scheduler", { skip: process.platform === "win32" }, async t => {
  const data = await home(t), cwd = await dir(t), other = await dir(t);
  const runId = "wf_control";
  await mkdir(path.join(data, "runs"), { recursive: true });
  const record = path.join(data, "runs", runId + ".json");
  const control = await openControl(data, runId, () => assert.fail("unexpected cancellation"));
  t.after(() => control.close());
  const server = new WorkflowMcpServer({ cwd, version: "1" });
  t.after(() => server.close());
  const send = async (action: string, threadId = "owner") => {
    const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "control_workflow", _meta: { threadId }, arguments: { runId, action } } }) as any;
    return reply.result.content[0].text;
  };
  await writeFile(record, JSON.stringify({ runId, cwd: other, status: "running", workflowSession: "thread:owner" }));
  assert.match(await send("pause"), /no such run/);
  await writeFile(record, JSON.stringify({ runId, cwd, status: "running", workflowSession: "thread:owner" }));
  assert.match(await send("pause", "neighbor"), /no such run/);
  assert.match(await send("pause", ""), /no such run/);
  assert.equal(JSON.parse(await send("pause")).state, "paused");
  assert.match(await send("stop-agent"), /positive agent index/);
  assert.equal(JSON.parse(await send("continue")).state, "running");
});

test("native statusline shows only the current project's recent workflow alongside the thread", async t => {
  await home(t);
  const cwd = await dir(t);
  const { recordFinish } = await import("../src/cli/ultracode.js");
  const server = new WorkflowMcpServer({ cwd, version: "1" });
  t.after(() => server.close());
  const rpc = async (method: string, params: Record<string, unknown> = {}) =>
    (await server.handle({ jsonrpc: "2.0", id: 1, method, params }) as any).result;
  const provider = (await rpc("tools/list")).tools.find((item: any) => item.name === "workflow_footer");
  const uri = provider._meta["openai/ui"].entrypoints[0].resourceUri;
  const read = async (folder: string) => {
    const thread = { name: "My thread", model: { display_name: "Astra" }, workspace: { cwd: folder } };
    const response = await rpc("resources/read", { uri, _meta: { "com.openai/codex-statusline-state": { thread } } });
    return response.contents[0].text;
  };
  await recordFinish(cwd, "docs-demo", "completed", Date.now() - 17000, 4, 4, 354900);
  const same = await read(cwd);
  assert.match(same, /My thread/);
  assert.match(same, /docs-demo.*4\/4.*354.9k tokens.*completed/);
  assert.doesNotMatch(await read(await dir(t)), /docs-demo/);
  await recordFinish(cwd, "bad#[fg=red]", "failed", Date.now(), 1, 2, 0);
  assert.doesNotMatch(await read(cwd), /#\[fg/);
});

test("the workflow authoring agent inherits project auto-compaction", async t => {
  await home(t);
  const cwd = await dir(t);
  const { setAutoCompactTokens } = await import("../src/agent-settings.js");
  await setAutoCompactTokens(cwd, 310000);
  const runner = new ScriptedAgentRunner(call => {
    assert.equal(call.autoCompactTokens, 310000);
    return { script: "export const meta = {name:'sample',description:'test'}; return 1" };
  });
  assert.equal((await composeScript("compose", runner, cwd)).name, "sample");
});

test("same-project chats own separate live and finished lanes, dock targets, and history", { skip: process.platform === "win32" }, async t => {
  const data = await home(t), cwd = await dir(t);
  const { workflowLane, workflowSession } = await import("../src/cli/ultracode.js");
  const { SnapshotReader } = await import("../src/cli/snapshot.js");
  const { launchDetached, waitForRun } = await import("../src/cli/detach.js");
  const server = new WorkflowMcpServer({
    cwd, version: "1",
    launch: (args, options) => launchDetached(args, {
      ...options, cli, notify: false,
      env: { ...options.env, CODEX_WORKFLOW_FAKE_AGENT: "1" },
    }),
  });
  t.after(() => server.close());
  const request = async (method: string, params: Record<string, unknown>) =>
    (await server.handle({ jsonrpc: "2.0", id: 1, method, params }) as any).result;
  const footer = async (id: string) => (await request("resources/read", {
    uri: "ui://codex-workflow/footer",
    _meta: { "com.openai/codex-statusline-state": { thread: { id, workspace: { cwd } } } },
  })).contents[0].text;
  const start = async (threadId: string) => {
    const result = await request("tools/call", {
      name: "ask", _meta: { threadId }, arguments: { task: threadId, parallel: false },
    });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text).runId as string;
  };
  const [a, b] = await Promise.all([start("left"), start("right")]);
  for (const runId of [a, b]) assert.equal((await waitForRun(runId, { timeoutMs: 15000 })).state, "completed");
  const left = workflowSession("left"), right = workflowSession("right");
  // The final run record is written just before the completion meter.
  for (let i = 0; i < 100; i++) {
    if ((await workflowLane(cwd, left)).runId && (await workflowLane(cwd, right)).runId) break;
    await delay(20);
  }
  const history = new SnapshotReader(data, left);
  assert.deepEqual((await history.list()).map(r => r.runId), [a]);
  assert.equal(await history.load(b), undefined);
  assert.equal((await new SnapshotReader(data).list()).length, 2);
  assert.equal((await workflowLane(cwd, left)).runId, a);
  assert.equal((await workflowLane(cwd, right)).runId, b);
  assert.match(await footer("right"), /◯  ask.*completed/);
  assert.doesNotMatch(await footer("new"), /◯  /);
  const control = await openControl(data, "active", () => {});
  t.after(() => control.close());
  await writeFile(path.join(data, "runs/active.lock"), "");
  await writeFile(path.join(data, "runs/active.json"), JSON.stringify({
    runId: "active", name: "left-only", workflowSession: left, cwd, status: "running", startedAt: Date.now(),
  }));
  assert.match(await footer("left"), /1 running.*left-only/);
  assert.equal((await workflowLane(cwd, left)).runId, "active");
  assert.doesNotMatch(await footer("right"), /left-only/);
  assert.equal((await workflowLane(cwd, right)).runId, b);
});
