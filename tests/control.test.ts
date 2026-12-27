import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { controlRun, openControl } from "../src/cli/control.js";
import { ScriptedAgentRunner, WorkflowAbortError, WorkflowController } from "../src/index.js";

const runId = "wf_controls";
const meta = "export const meta = { name: 'control', description: 'Exercise scheduling' }\n";
const options = { timeout: process.platform === "win32" ? 45000 : 8000 };

function checkpoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function temporaryHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "workflow-control-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("controls work across processes, isolate runs and remove the socket on close", options, async (t) => {
  const home = await temporaryHome(t);
  const control = await openControl(home, runId, () => assert.fail("unexpected cancellation"));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      'import { controlRun } from "./src/cli/control.ts"; console.log(await controlRun(process.argv[1], process.argv[2], "pause"));',
      home, runId,
    ]);
    assert.equal(stdout.trim(), "paused");
    assert.equal(await controlRun(home, runId, "status"), "paused");
    await assert.rejects(controlRun(home, "different", "continue"));
    await assert.rejects(openControl(home, runId, () => {}), /EADDRINUSE|EACCES/);
    assert.equal(await controlRun(home, runId, "continue"), "running");
    if (process.platform !== "win32") assert.equal((await stat(path.join(home, "control"))).mode & 0o077, 0);
  } finally {
    await control.close();
  }
  await control.close();
  assert.deepEqual(await readdir(path.join(home, "control")), []);
  await assert.rejects(controlRun(home, runId, "status"));
});

test("pause defers queued calls without stopping an active agent or tripping the idle timeout", options, async (t) => {
  const home = await temporaryHome(t);
  const control = await openControl(home, runId, () => {});
  const firstDone = checkpoint();
  const runner = new ScriptedAgentRunner(async (call) => {
    if (call.index === 1) {
      await controlRun(home, runId, "pause");
      firstDone.resolve();
    }
    return call.prompt;
  });
  const controller = new WorkflowController({
    cwd: home, runner, concurrency: 1, workflowIdleTimeoutMs: 250,
    waitUntilRunning: control.waitUntilRunning,
  });
  const output = controller.run({ script: meta + "return await parallel([() => agent('a'), () => agent('b')])" });
  try {
    await Promise.race([firstDone.promise, output]);
    await delay(400);
    assert.equal(runner.calls.length, 1);
    await controlRun(home, runId, "continue");
    assert.deepEqual((await output).result, ["a", "b"]);
  } finally {
    await control.close();
  }
});

test("a paused retry waits for continue", options, async (t) => {
  const home = await temporaryHome(t);
  const control = await openControl(home, runId, () => {});
  const failed = checkpoint();
  const runner = new ScriptedAgentRunner(async () => {
    if (runner.calls.length === 1) {
      await controlRun(home, runId, "pause");
      failed.resolve();
      throw new Error("transient");
    }
    return "done";
  });
  const controller = new WorkflowController({ cwd: home, runner, waitUntilRunning: control.waitUntilRunning });
  const output = controller.run({ script: meta + "return await agent('retry')" });
  try {
    await Promise.race([failed.promise, output]);
    await delay(650);
    assert.equal(runner.calls.length, 1);
    await controlRun(home, runId, "continue");
    assert.equal((await output).result, "done");
  } finally {
    await control.close();
  }
});

test("cancel releases paused calls, signals only once, and cannot be undone", options, async (t) => {
  const home = await temporaryHome(t);
  const abort = new AbortController();
  let count = 0;
  const control = await openControl(home, runId, () => { count++; abort.abort(); });
  try {
    await controlRun(home, runId, "pause");
    const waiting = assert.rejects(control.waitUntilRunning(abort.signal), WorkflowAbortError);
    const otherAbort = new AbortController();
    const other = assert.rejects(control.waitUntilRunning(otherAbort.signal), WorkflowAbortError);
    otherAbort.abort();
    await other;
    assert.equal(await controlRun(home, runId, "cancel"), "cancelling");
    await waiting;
    assert.equal(await controlRun(home, runId, "cancel"), "cancelling");
    assert.equal(await controlRun(home, runId, "continue"), "cancelling");
    assert.equal(count, 1);
    await assert.rejects(control.waitUntilRunning(new AbortController().signal), WorkflowAbortError);
  } finally {
    await control.close();
  }
});

test("controls refuse a shared directory and handle a long data path", { ...options, skip: process.platform === "win32" }, async (t) => {
  const home = await temporaryHome(t);
  const shared = path.join(home, "control");
  await mkdir(shared);
  await chmod(shared, 0o755);
  await assert.rejects(openControl(home, runId, () => {}), /private/);
  const long = path.join(home, "a".repeat(125));
  await mkdir(long);
  const control = await openControl(long, runId, () => {});
  try {
    assert.equal(await controlRun(long, runId, "status"), "running");
  } finally {
    await control.close();
  }
});

test("a resumed run can reclaim the endpoint of a crashed process", options, async (t) => {
  const home = await temporaryHome(t);
  await promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e",
    'import { openControl } from "./src/cli/control.ts"; await openControl(process.argv[1], process.argv[2], () => {}); process.exit(0);',
    home, runId,
  ]);
  const control = await openControl(home, runId, () => {});
  try {
    assert.equal(await controlRun(home, runId, "pause"), "paused");
    await assert.rejects(controlRun(home, runId, "invalid" as "status"), /Invalid workflow (?:control|IPC) response/);
    const pending = assert.rejects(control.waitUntilRunning(new AbortController().signal), WorkflowAbortError);
    await control.close();
    await pending;
  } finally {
    await control.close();
  }
});

test("controls check the launcher's project and thread when a run has an owner", options, async (t) => {
  const home = await temporaryHome(t);
  const runtime = await temporaryHome(t);
  const otherProject = await temporaryHome(t);
  const keys = ["CODEX_ULTRA_RUNTIME", "CODEX_THREAD_ID"] as const;
  const before = keys.map(key => process.env[key]);
  t.after(() => {
    keys.forEach((key, index) => {
      const value = before[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  const dir = path.join(home, "runs");
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, runId + ".json"), JSON.stringify({
    runId, cwd: home, workflowSession: "thread:owner",
  }), { mode: 0o600 });
  await writeFile(path.join(runtime, "project"), home, { mode: 0o600 });
  process.env.CODEX_ULTRA_RUNTIME = runtime;
  process.env.CODEX_THREAD_ID = "owner";
  const control = await openControl(home, runId, () => assert.fail("unexpected cancellation"));
  t.after(() => control.close());
  assert.equal(await controlRun(home, runId, "pause"), "paused");
  process.env.CODEX_THREAD_ID = "foreign";
  await assert.rejects(controlRun(home, runId, "cancel"), /identity/i);
  process.env.CODEX_THREAD_ID = "owner";
  await writeFile(path.join(runtime, "project"), otherProject);
  await assert.rejects(controlRun(home, runId, "cancel"), /identity/i);
  await writeFile(path.join(runtime, "project"), home);
  assert.equal(await controlRun(home, runId, "status"), "paused");
});
