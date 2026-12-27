import { createHash } from "node:crypto";
import { consumeKeywordSuppression, hasUltracodeKeyword, ProjectMode } from "../src/cli/ultracode.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { controlRun, openControl } from "../src/cli/control.js";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");

test("the same question has one agent in direct mode and verified fan-out with Ultracode", async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "ultra-smoke-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const invoke = async (...args: string[]) =>
    (
      await exec(process.execPath, [cli, ...args], {
        cwd,
        env: {
          ...process.env,
          CODEX_WORKFLOW_HOME: cwd,
          CODEX_WORKFLOW_FAKE_AGENT: "1",
        },
      })
    ).stdout.trim();
  assert.equal(await invoke("ultracode", "status", "--short"), "OFF");
  const direct = JSON.parse(await invoke("ask", "--json", "--", "Describe the tests"));
  assert.equal(direct.stats.agentCount, 1);
  const directRecord = JSON.parse(await readFile(path.join(cwd, "runs", direct.runId + ".json"), "utf8"));
  assert.equal(directRecord.agentCalls[0].model, "gpt-6.2-sol");
  assert.equal(directRecord.agentCalls[0].effort, "medium");
  assert.equal(await invoke("ultracode", "toggle", "--short"), "ON");
  const task = "Check how the suite is organized";
  const run = JSON.parse(await invoke("ask", "--json", "--", task));
  assert.equal(run.stats.failures.length, 0);
  assert.ok(run.stats.agentCount >= 5 && run.stats.agentCount <= 6);
  const record = JSON.parse(await readFile(path.join(cwd, "runs", run.runId + ".json"), "utf8"));
  assert.equal(record.cwd, cwd);
  assert.equal(record.agentCalls.length, run.stats.agentCount);
  assert.equal(record.limits.agentMaxAttempts, 1);
  assert.equal(record.args.task, task);
  assert.equal(record.fakeAgent, true);
  assert.deepEqual(
    record.agentCalls.map((a: { model: string }) => a.model),
    ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol"],
  );
  assert.ok(record.agentCalls.every((a: { effort: string }) => a.effort === "medium"));
  const design = JSON.parse(
    await invoke("ask", "--json", "--mode", "direct", "--design", "--", "Choose a design"),
  );
  const designRecord = JSON.parse(await readFile(path.join(cwd, "runs", design.runId + ".json"), "utf8"));
  assert.equal(designRecord.agentCount, 1);
  assert.equal(designRecord.agentCalls[0].model, "gpt-6.2-sol");
  assert.equal(designRecord.agentCalls[0].effort, "medium");
  assert.equal(await invoke("ultracode", "status", "--short"), "ON");
  await assert.rejects(invoke("resume", run.runId, "--cwd", tmpdir(), "--json"), /another project/);
  assert.equal(await invoke("ultracode", "off", "--short"), "OFF");
  const resumed = JSON.parse(await invoke("resume", run.runId, "--json"));
  assert.equal(resumed.stats.cacheHits, run.stats.agentCount);
  await assert.rejects(invoke("tui"), /interactive terminal/i);
  await assert.rejects(invoke("ask", "--json", "--tui", "Task"), /--tui/);
  await assert.rejects(invoke("ultracode", "overflow"), /on.*off/i);
});

test("launcher scope, keyword routing and advisory size stay independent", async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "ultra-settings-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "project"), cwd);
  const invoke = async (session: boolean, ...args: string[]) => JSON.parse((await exec(process.execPath, [cli, "--json", ...args], {
    cwd, env: { ...process.env, CODEX_WORKFLOW_HOME: cwd, CODEX_WORKFLOW_FAKE_AGENT: "1", CODEX_ULTRA_RUNTIME: session ? cwd : "" },
  })).stdout);
  const mode = (...args: string[]) => invoke(true, "ultracode", ...args);
  assert.equal((await mode("session", "on")).session, true);
  assert.equal((await invoke(false, "ultracode", "status")).enabled, false);
  await Promise.all([mode("size", "large"), mode("keyword", "off")]);
  assert.deepEqual(await mode("status"), { project: cwd, enabled: true, size: "large", keyword: false, session: true });
  assert.equal((await mode("off")).session, false);
  const task = "Trace ULTRACODE behavior";
  assert.equal((await invoke(true, "ask", "--", task)).stats.agentCount, 1);
  await mode("keyword", "on");
  assert.equal((await invoke(true, "ask", "--", "ultracoder")).stats.agentCount, 1);
  assert.equal((await invoke(true, "ask", "--mode", "direct", "--", task)).stats.agentCount, 1);
  const run = await invoke(true, "ask", "--", task);
  assert.ok(run.stats.agentCount > 1);
  const record = JSON.parse(await readFile(path.join(cwd, "runs", run.runId + ".json"), "utf8"));
  assert.equal(record.args.size, "large");
  assert.equal((await mode("status")).enabled, false);
});

test("short progress shows live control metrics for the current project", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(path.join(await realpath(tmpdir()), "ultra-meter-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runs = path.join(home, "runs");
  const cwd = path.join(home, "project");
  const other = path.join(home, "other");
  await Promise.all([mkdir(runs), mkdir(cwd), mkdir(other)]);
  const saveRunning = async (id: string, name: string, dir: string, age: number) => {
    await Promise.all([
      writeFile(path.join(runs, `${id}.lock`), ""),
      writeFile(path.join(runs, `${id}.json`), JSON.stringify({ name, status: "running", cwd: dir, startedAt: Date.now() - age })),
    ]);
  };
  await Promise.all([
    saveRunning("active", "docs-demo#[red] \u001b[31m", cwd, 12_000),
    saveRunning("paused", "older-workflow", cwd, 20_000),
    saveRunning("foreign", "outside-project", other, 5000),
    saveRunning("stale", "missing-control", cwd, 1000),
  ]);
  const controls = [];
  try {
    controls.push(await openControl(home, "active", () => {}, undefined, true, () => ({ finished: 2, agents: 4, tokens: 12_345 })));
    controls.push(await openControl(home, "paused", () => {}));
    controls.push(await openControl(home, "foreign", () => {}));
    await controlRun(home, "paused", "pause");
    const { stdout } = await exec(process.execPath, [cli, "ultracode", "status", "--short", "--progress"], {
      cwd, env: { ...process.env, CODEX_WORKFLOW_HOME: home, CODEX_ULTRA_RUNTIME: "", CODEX_THREAD_ID: "" },
    });
    assert.match(stdout.trim(), /^OFF · medium · 1 running, 1 paused · docs-demo [\p{L}\p{N} ]+ · ▰▰▱▱ 2\/4 · \d+s · 12\.3k tok$/u);
  } finally {
    await Promise.all(controls.map(control => control.close()));
  }
});

test("session toggles follow the chat across /new within a launcher", async t => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "ultra-threads-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "project"), cwd);
  const mode = async (id: string, ...args: string[]) => JSON.parse((await exec(process.execPath,
    [cli, "ultracode", ...args, "--json"], {
      cwd, env: { ...process.env, CODEX_THREAD_ID: id, CODEX_WORKFLOW_HOME: cwd, CODEX_ULTRA_RUNTIME: cwd },
    })).stdout);
  await mode("one", "session", "on");
  assert.equal((await mode("two", "status")).enabled, false);
  assert.equal((await mode("one", "status")).enabled, true);
  await mode("two", "session", "off");
  assert.equal((await mode("one", "status")).enabled, true);
});

test("one-turn requests skip code examples and descriptive or negative workflow mentions", () => {
  for (const prompt of ["`ultracode`", "```ts\nconst x = `ultracode`\n```", "do not run a workflow",
    "How do I use a workflow?", "`use a workflow`", "ultracoder", "my_ultracode"]) {
    assert.equal(hasUltracodeKeyword(prompt), false, prompt);
  }
  for (const prompt of ["`ultracode` then ULTRACODE!", "Use a workflow", "Can you run a workflow?",
    "Please start a dynamic workflow", "Check this, then run a workflow"]) {
    assert.equal(hasUltracodeKeyword(prompt), true, prompt);
  }
});

test("composer suppression is consumed only by the matching chat and submitted prompt", async (t) => {
  const runtime = await mkdtemp(path.join(await realpath(tmpdir()), "ultra-suppression-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const previous = process.env;
  process.env = { ...previous, CODEX_ULTRA_RUNTIME: runtime, CODEX_THREAD_ID: "first" };
  t.after(() => { process.env = previous; });
  await writeFile(path.join(runtime, "project"), runtime);
  const task = "ultracode review";
  const digest = createHash("sha256").update("first\0" + task).digest("hex");
  await writeFile(path.join(runtime, "suppress-" + digest + ".pending"), "");
  assert.equal(consumeKeywordSuppression("different prompt"), false);
  process.env.CODEX_THREAD_ID = "second";
  assert.equal(consumeKeywordSuppression(task), false);
  process.env.CODEX_THREAD_ID = "first";
  assert.equal(consumeKeywordSuppression(" " + task), true);
  assert.equal(new ProjectMode(runtime, runtime).keywordIgnored(), true);
  process.env.CODEX_THREAD_ID = "second";
  assert.equal(new ProjectMode(runtime, runtime).keywordIgnored(), false);
  process.env.CODEX_THREAD_ID = "first";
  assert.equal(consumeKeywordSuppression(task), false);
  assert.equal(new ProjectMode(runtime, runtime).keywordIgnored(), false);
});
