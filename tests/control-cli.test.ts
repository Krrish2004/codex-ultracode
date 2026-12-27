import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RunRecord } from "../src/run-store.js";
import type { WorkflowProgressEvent } from "../src/types.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const options = { timeout: process.platform === "win32" ? 90_000 : 30_000 };
const WORKFLOW = `export const meta = { name: 'cli_controls', description: 'Exercise live CLI control' }
const delay = ms => Bun.sleep(ms)

const first = await agent('first task', { label: 'first' })
while (!(await Bun.file('release').exists())) await delay(20)
const second = agent('second task', { label: 'second' })
// Give the request time to reach the controller before reporting the checkpoint.
await delay(100)
log('second task requested')
return [first, await second]
`;

function startCli(dir: string, ...args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, CODEX_WORKFLOW_HOME: dir, CODEX_WORKFLOW_FAKE_AGENT: "1", NO_COLOR: "1" },
    timeout: process.platform === "win32" ? 45_000 : 15_000,
  });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { stderr += error.message; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, result };
}

async function whenReady<T>(
  run: ReturnType<typeof startCli>,
  description: string,
  check: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + (process.platform === "win32" ? 25_000 : 8_000);
  while (Date.now() < deadline) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      const result = await run.result;
      assert.fail(`CLI exited while waiting for ${description} (code ${result.code})\n${result.stderr}`);
    }
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function pausedRun(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "workflow-cli-control-"));
  let run: ReturnType<typeof startCli> | undefined;
  t.after(async () => {
    if (run) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGTERM");
      await run.result;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, "workflow.js");
  await writeFile(script, WORKFLOW);
  run = startCli(dir, "run", script, "--json");

  const runsDir = path.join(dir, "runs");
  const file = await whenReady(run, "the run record", async () =>
    (await readdir(runsDir)).find((entry) => /^wf_.*\.json$/.test(entry)),
  );
  const runId = path.basename(file, ".json");
  const record = async () => JSON.parse(await readFile(path.join(runsDir, file), "utf8")) as RunRecord;
  const events = async () => {
    const contents = await readFile(path.join(runsDir, `${runId}.events.jsonl`), "utf8");
    // A concurrent append may leave the last line incomplete.
    return contents.split("\n").slice(0, -1).flatMap((line) => {
      const entry = JSON.parse(line) as { type: string; event: WorkflowProgressEvent };
      return entry.type === "progress" ? [entry.event] : [];
    });
  };
  await whenReady(run, "the first agent to complete", async () =>
    (await events()).find((event) => event.type === "agent" && event.label === "first" && event.state === "completed"),
  );

  async function control(action: "pause" | "continue" | "cancel", state: string) {
    const result = await startCli(dir, action, runId, "--json").result;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { runId, state });
  }

  await control("pause", "paused");
  await writeFile(path.join(dir, "release"), "");
  const pausedEvents = await whenReady(run, "the workflow to request the second agent", async () => {
    const progress = await events();
    if (progress.some((event) => event.type === "log" && event.message === "second task requested")) return progress;
  });
  assert.equal(pausedEvents.some((event) => event.type === "agent" && event.label === "second"), false);

  return { dir, runId, run, record, control };
}

test("CLI pause holds new agents until continue", options, async (t) => {
  const { dir, runId, run, control } = await pausedRun(t);
  const panel = await startCli(dir, "ultracode", "status", "--short", "--progress").result;
  assert.match(panel.stdout, /1 paused/);
  await control("continue", "running");

  const result = await run.result;
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.runId, runId);
  assert.equal(output.status, "completed");
  assert.deepEqual(output.result, ["fake:first task", "fake:second task"]);
});

test("CLI cancel stops a paused run and resume reuses its completed agent", options, async (t) => {
  const { dir, runId, run, record, control } = await pausedRun(t);
  await control("cancel", "cancelling");

  const cancelled = await run.result;
  assert.equal(cancelled.code, 130, cancelled.stderr);
  assert.ok(cancelled.stderr.includes(`codex-workflow resume ${runId}`), cancelled.stderr);
  const partial = await record();
  assert.equal(partial.status, "cancelled");
  assert.deepEqual(partial.agentCalls?.map(({ label, state }) => [label, state]), [["first", "completed"]]);

  const resumed = await startCli(dir, "resume", runId, "--json").result;
  assert.equal(resumed.code, 0, resumed.stderr);
  const output = JSON.parse(resumed.stdout);
  assert.equal(output.runId, runId);
  assert.equal(output.status, "completed");
  assert.deepEqual(output.result, ["fake:first task", "fake:second task"]);
  assert.equal(output.stats.agentCount, 2);
  assert.equal(output.stats.cacheHits, 1);
  assert.deepEqual((await record()).agentCalls?.map(({ label, state }) => [label, state]), [
    ["first", "cached"],
    ["second", "completed"],
  ]);
});
