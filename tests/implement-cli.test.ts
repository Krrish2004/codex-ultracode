import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { AgentControls, openControl } from "../src/cli/control.js";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(path.join(tmpdir(), "implement-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, CODEX_WORKFLOW_HOME: cwd, CODEX_WORKFLOW_FAKE_AGENT: "1" },
  });
  return { cwd, run };
}

test("implement checks inputs before starting a run", async t => {
  const { run } = await fixture(t);
  await assert.rejects(run("implement"), /Your task/);
  for (const value of ["npm test", "[]", '["", "test"]', '["npm",7]', JSON.stringify(["npm", "\0"])]) {
    await assert.rejects(run("implement", "--check", value, "--", "task"), /--check requires an argument array/);
  }
  for (const value of ["2", "65", "4.5", "-1"]) {
    await assert.rejects(run("implement", "--max-agents", value, "--", "task"), /--max-agents from 3 to 64/);
  }
  await assert.rejects(run("implement", "--design", "--max-agents", "4", "--check", '["npm","test"]', "--", "task"), /requires real agents/);
  assert.deepEqual(JSON.parse((await run("runs", "--json")).stdout), []);
});

test("privileged workflow configuration cannot be overridden or reached through run", async t => {
  const { cwd, run } = await fixture(t);
  for (const name of ["config", "provider", "bun", "args", "agent-retries"]) {
    await assert.rejects(run("implement", `--${name}`, "override", "--", "task"), /unavailable with implement/);
  }
  const bundled = path.resolve("workflows/implement.js");
  await assert.rejects(run("run", bundled), /Use implement/);
  const alias = path.join(cwd, "alias.js");
  await symlink(bundled, alias);
  await assert.rejects(run("run", alias), /Use implement/);

  const ordinary = path.join(cwd, "ordinary.js");
  await writeFile(ordinary, 'export const meta = {name:"ordinary",description:"test"}\nreturn "ordinary"');
  await assert.rejects(run("run", ordinary, "--config", path.resolve("workflows/implement.config.mjs")), /Use implement/);
});

test("implementation records cannot be resumed or saved as normal workflows", async t => {
  const { cwd, run } = await fixture(t);
  const directory = path.join(cwd, "runs");
  await mkdir(directory);
  await writeFile(path.join(directory, "wf_privileged.json"), JSON.stringify({
    runId: "wf_privileged", source: "scriptPath", status: "completed", cwd, implementation: true,
  }));
  await assert.rejects(run("resume", "wf_privileged"), /start a new implementation run/);
  await assert.rejects(run("resume", "wf_privileged", "--snapshot"), /start a new implementation run/);
  await assert.rejects(run("save", "wf_privileged", "copy"), /start a new implementation run/);
});

test("a failed implementation suggests a fresh implementation", async t => {
  const { cwd } = await fixture(t);
  await assert.rejects(exec(process.execPath, [cli, "implement", "--", "task"], {
    cwd,
    env: { ...process.env, CODEX_WORKFLOW_HOME: cwd, CODEX_WORKFLOW_FAKE_AGENT: "" },
  }), (error: unknown) => {
    assert.ok(error instanceof Error && "stderr" in error);
    assert.match(String(error.stderr), /Start a fresh run with codex-workflow implement/);
    assert.doesNotMatch(String(error.stderr), /codex-workflow resume|Iterate:/);
    return true;
  });
});

test("implementation agent restarts are rejected while other controls remain available", { skip: process.platform === "win32" }, async t => {
  const { cwd, run } = await fixture(t);
  const agents = new AgentControls();
  const runId = "wf_implementation";
  const attempt = agents.begin(runId, 1, new AbortController().signal);
  const control = await openControl(cwd, runId, () => {}, agents, false);
  try {
    await assert.rejects(run("restart-agent", runId, "1"), /start a new implementation run/);
    assert.equal(attempt.signal.aborted, false);
    assert.equal(JSON.parse((await run("pause", runId, "--json")).stdout).state, "paused");
    assert.equal(JSON.parse((await run("continue", runId, "--json")).stdout).state, "running");
    await run("stop-agent", runId, "1");
    assert.equal(attempt.action, "stop");
  } finally {
    attempt.finish();
    await control.close();
  }
});
