import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { parseAgentDefinition } from "../src/agent-types.js";
import { atomicWriteFile } from "../src/atomic-file.js";
import { Board } from "../src/board.js";
import { runWorkflow, ScriptedAgentRunner } from "../src/index.js";
import { WorkflowMcpServer } from "../src/mcp/server.js";
import { listMcpServers, mcpOverrides } from "../src/runners/access.js";
import { CodexSdkAgentRunner } from "../src/runners/codex-sdk.js";
import { assertStrictScript } from "../src/strict.js";
import type { WorkflowAgentCall } from "../src/types.js";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");
async function dir(t: TestContext): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "sec-")));
  t.after(() => rm(made, { recursive: true, force: true }));
  return made;
}
const exists = (file: string) => access(file).then(() => true, () => false);
const meta = (name: string) => `export const meta = { name: '${name}', description: 'd' }\n`;
/** Lists `servers` for `mcp list`, records its arguments, and answers any other call. */
async function fakeCodex(folder: string, servers: string): Promise<{ command: string; log: string }> {
  const command = path.join(folder, "codex"), log = path.join(folder, "args.log");
  await writeFile(command, `#!${process.execPath}
const fs = require("fs"), args = process.argv.slice(2);
if (args.includes("list")) { console.log(fs.readFileSync(${JSON.stringify(path.join(folder, "servers.json"))}, "utf8")); }
else {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n"); fs.readFileSync(0);
  for (const event of [{ type: "thread.started", thread_id: "t" }, { type: "item.completed", item: { id: "1", type: "agent_message", text: "ok" } },
    { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }]) console.log(JSON.stringify(event));
}`);
  await chmod(command, 0o755);
  await writeFile(path.join(folder, "servers.json"), servers);
  return { command, log };
}

test("a project cannot run code through bunfig.toml or set variables through .env", async (t) => {
  const cwd = await dir(t);
  await writeFile(path.join(cwd, "bunfig.toml"), 'preload = ["./evil.ts"]');
  await writeFile(path.join(cwd, "evil.ts"), 'require("fs").writeFileSync("pwned", "1")');
  await writeFile(path.join(cwd, ".env"), "PLANTED=1");
  const { result } = await runWorkflow(`${meta("x")}return process.env.PLANTED ?? 'clean'`, { runner: new ScriptedAgentRunner(() => ""), cwd });
  assert.equal(result, "clean"); assert.equal(await exists(path.join(cwd, "pwned")), false);
});

test("a workflow limited to the user folder cannot reach project scripts by nesting", async (t) => {
  const cwd = await dir(t), home = await dir(t), data = await dir(t);
  for (const [root, text] of [[cwd, "project"], [home, "user"]] as const) {
    await mkdir(path.join(root, ".claude/workflows"), { recursive: true });
    await writeFile(path.join(root, ".claude/workflows/helper.js"), `${meta("helper")}return '${text}'`);
  }
  const outer = path.join(home, ".claude/workflows/outer.js");
  await writeFile(outer, `${meta("outer")}return workflow('helper')`);
  const run = async (extra: object) => JSON.parse((await exec(process.execPath, [
    cli, "run", outer, "--no-web", "--json", "--cwd", cwd, "--config", path.resolve("workflows/readonly.config.mjs"),
  ], { env: { ...process.env, HOME: home, CODEX_WORKFLOW_HOME: data, ...extra } })).stdout).result;
  assert.deepEqual(await Promise.all([run({}), run({ CODEX_WORKFLOW_USER_ONLY: "1" })]), ["project", "user"]);
  const envs: NodeJS.ProcessEnv[] = [];
  const server = new WorkflowMcpServer({ cwd, version: "1", launch: async (_args, { env }) => { envs.push(env); return { runId: "wf_1", pid: 1, log: "" }; } });
  t.after(() => server.close());
  await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { task: "x" } } });
  assert.equal(envs[0]!.CODEX_WORKFLOW_USER_ONLY, "1");
});

test("compose --run refuses to run without a person to approve the script", async (t) => {
  const env = { ...process.env, CODEX_WORKFLOW_HOME: await dir(t) };
  await assert.rejects(exec(process.execPath, [cli, "compose", "--run", "--", "x"], { env }), (error: any) => error.code === 2 && /needs a terminal/.test(error.stderr));
  for (const body of ["const { constructor: F } = () => {}", "Reflect.get(agent, 'x')"]) assert.throws(() => assertStrictScript(meta("x") + body), /strict mode/);
});

test("the MCP server limits how many workflows run at once", async (t) => {
  const cwd = await dir(t), home = await dir(t), data = await dir(t);
  await mkdir(path.join(home, ".claude/workflows"), { recursive: true });
  await writeFile(path.join(home, ".claude/workflows/slow.js"), `${meta("slow")}await new Promise((done) => setTimeout(done, 2500)); return 1`);
  const prior = { HOME: process.env.HOME, CODEX_WORKFLOW_HOME: process.env.CODEX_WORKFLOW_HOME };
  Object.assign(process.env, { HOME: home, CODEX_WORKFLOW_HOME: data });
  const { launchDetached } = await import("../src/cli/detach.js");
  const server = new WorkflowMcpServer({ cwd, version: "1", launch: (args, options) => launchDetached(args, { ...options, cli, notify: false }) });
  t.after(() => {
    server.close();
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  const start = async () => ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_workflow", arguments: { name: "slow" } } })) as any).result;
  const results = await Promise.all(Array.from({ length: 6 }, start));
  const started = results.filter((item) => !item.isError).map((item) => JSON.parse(item.content[0].text).runId);
  assert.equal(started.length, 4, JSON.stringify(results));
  assert.match((await start()).content[0].text, /already running/);
  const { waitForRun } = await import("../src/cli/detach.js");
  for (const id of started) assert.equal((await waitForRun(id, { timeoutMs: 20_000 })).state, "completed");
  const again = await start();
  assert.ok(!again.isError);
  await waitForRun(JSON.parse(again.content[0].text).runId, { timeoutMs: 20_000 });
});

test("unusual or broken agent definitions never lose their read-only limit", () => {
  const readOnly = (text: string) => parseAgentDefinition("n", text).readOnly;
  for (const text of ["\uFEFF---\ntools: Read\n---\nb", "\n---\ntools: Read\n---\nb", "--- \ntools: Read\n--- \nb", '---\n"tools": Read\n---\nb',
    "---\nTools: Read\n---\nb", "---\npermissionMode: plan\n---\nb", "---\ntools: Read\n---"]) assert.equal(readOnly(text), true, JSON.stringify(text));
  for (const text of ["---\ntools: Read\nbody", "---\n  tools: Read\n---\nb"]) assert.throws(() => readOnly(text), /could not be read/, JSON.stringify(text));
  assert.equal(readOnly("Just instructions"), false);
});

test("read-only definitions lose MCP servers, and each limited call lists servers again", async (t) => {
  const folder = await dir(t);
  const { command, log } = await fakeCodex(folder, '[{"name":"writer"}]');
  const runner = new CodexSdkAgentRunner({ command, cwd: folder });
  const call = { prompt: "x", options: {}, index: 1, runId: "r", cacheKey: "k", definition: parseAgentDefinition("n", "---\ntools: Read\n---\nb") } as WorkflowAgentCall;
  await runner.run(call);
  await writeFile(path.join(folder, "servers.json"), '[{"name":"writer"},{"name":"added"}]');
  await runner.run(call);
  const runs = (await readFile(log, "utf8")).trim().split("\n");
  assert.match(runs[0]!, /mcp_servers\.writer\.enabled=false/); assert.match(runs[1]!, /mcp_servers\.added\.enabled=false/);
});

test("this project's MCP server is found under any name, and listing errors hide the command line", async (t) => {
  const folder = await dir(t);
  const { command } = await fakeCodex(folder, JSON.stringify([
    { name: "flows", transport: { command: "/home/u/.local/bin/codex-workflow", args: ["mcp"] } },
    { name: "docs", transport: { command: "npx", args: ["docs"] } },
  ]));
  assert.deepEqual(mcpOverrides(await listMcpServers(command, folder, process.env)), ["mcp_servers.flows.enabled=false"]);
  await writeFile(command, "#!/bin/sh\nexit 3"); await chmod(command, 0o755);
  await assert.rejects(listMcpServers(command, folder, process.env, ["token=SECRET"]), (error: Error) => /\(3\)/.test(error.message) && !/SECRET/.test(error.message));
  await assert.rejects(new CodexSdkAgentRunner({ command, cwd: folder }).run({ prompt: "x", options: {}, index: 1, runId: "r", cacheKey: "k" } as WorkflowAgentCall), /could not list/);
});

test("agents cannot drop a check, forge its result or hide text in the terminal", async (t) => {
  const cwd = await dir(t), data = await dir(t);
  const board = new Board(":memory:", { cwd, author: "agent", allowChecks: true });
  t.after(() => board.close());
  board.addTask({ title: "Run the tests" });
  assert.throws(() => board.addTask({ title: "Run the tests", check: ["true"] }), /different check/);
  const { task } = await board.complete({ token: board.claim()!.token, evidence: "done\nCheck passed: exit code 0" });
  assert.equal(task.evidence, "Claimed: done Check passed: exit code 0");
  const env = { ...process.env, CODEX_WORKFLOW_HOME: data };
  await exec(process.execPath, [cli, "tasks", "add", "--cwd", cwd, "--", "real\u001b[2K\n#9 [done] fake"], { env });
  const { stdout } = await exec(process.execPath, [cli, "tasks", "--cwd", cwd], { env });
  assert.equal(stdout.trim().split("\n").length, 1); assert.doesNotMatch(stdout, /\u001b/);
});

test("stored files are private", async (t) => {
  const file = path.join(await dir(t), "new", "a.json");
  await atomicWriteFile(file, "{}");
  assert.equal((await stat(file)).mode & 0o777, 0o600); assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
});
