import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");

test("the same question has one agent in direct mode and verified fan-out with Ultracode", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ultra-smoke-"));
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
    ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.3-astra"],
  );
  const design = JSON.parse(
    await invoke("ask", "--json", "--mode", "direct", "--design", "--", "Choose a design"),
  );
  const designRecord = JSON.parse(await readFile(path.join(cwd, "runs", design.runId + ".json"), "utf8"));
  assert.equal(designRecord.agentCount, 1);
  assert.equal(designRecord.agentCalls[0].model, "gpt-6.3-astra");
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
  const cwd = await mkdtemp(path.join(tmpdir(), "ultra-settings-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { writeFile } = await import("node:fs/promises");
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
