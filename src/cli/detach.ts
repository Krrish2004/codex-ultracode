import { mailbox, wake } from "./wake.js";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runsDir, workflowDataDir } from "../paths.js";
import { isRunLockHeld } from "../run-lock.js";
import { FileRunStore, type RunRecord } from "../run-store.js";

const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));
const NOTIFY_ENV = "CODEX_WORKFLOW_NOTIFY";
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 400;

export const RUN_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export interface DetachedRun {
  runId: string;
  pid: number;
  /** Output of the background process, including its result. */
  log: string;
}

/** Starts a CLI command in the background and returns once its run ID is known. */
export async function launchDetached(
  args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; notify?: boolean; cli?: string; hideOutput?: boolean } = {},
): Promise<DetachedRun> {
  const logs = path.join(workflowDataDir(), "logs");
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const log = path.join(logs, `${randomUUID()}.log`);
  const output = await open(log, "wx", 0o600);
  try {
    const child = spawn(process.execPath, [options.cli ?? cliPath, ...args], {
      cwd: options.cwd ?? process.cwd(),
      detached: true,
      env: { ...process.env, ...options.env, ...(options.notify === false ? {} : { [NOTIFY_ENV]: "1" }) },
      stdio: ["ignore", output.fd, output.fd, "ipc"],
    });
    const runId = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("the background run did not start in time"));
      }, START_TIMEOUT_MS);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("the background run ended before it started")));
      child.on("message", (message: { type?: string; runId?: string }) => {
        if (message?.type === "workflow-started" && message.runId) resolve(message.runId);
      });
      child.once("message", () => clearTimeout(timer));
      child.once("exit", () => clearTimeout(timer));
    }).catch(async (error: Error) => {
      // The log can hold private output, so callers that pass errors on only get its location.
      if (options.hideOutput) throw new Error(`${error.message}. See ${log}`);
      const detail = (await readFile(log, "utf8").catch(() => "")).trim().slice(-2000);
      throw new Error(detail ? `${error.message}: ${detail}` : error.message);
    });
    child.removeAllListeners();
    // A killed runner cannot send its own notice. Its long-lived MCP parent
    // observes exit without polling. Never resend a normal terminal event.
    const thread = options.env?.CODEX_THREAD_ID ?? process.env.CODEX_THREAD_ID;
    if (options.notify !== false && thread && mailbox(thread)) {
      const onExit = async () => {
        const { state } = await waitForRun(runId, { timeoutMs: 0 });
        if (state === "interrupted") await wake(runId, state, thread);
      };
      child.once("exit", () => void onExit().catch(() => {}));
    }
    child.disconnect();
    child.unref();
    return { runId, pid: child.pid!, log };
  } finally {
    await output.close();
  }
}

/** `run|ask|implement|resume --detach` */
export async function detachCommand(command: string, argv: string[], json: boolean): Promise<number> {
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const args = argv.filter((arg, index) => index >= end || arg !== "--detach");
  // The viewer cannot outlive a finished background run. Implement never starts one.
  if (command !== "implement") args.unshift("--no-web");
  try {
    const run = await launchDetached(args);
    if (json) console.log(JSON.stringify(run));
    else console.log(`Started ${run.runId} in the background.\n  Wait:   codex-workflow wait ${run.runId}\n  Result: codex-workflow show ${run.runId}\n  Log:    ${run.log}`);
    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Waits for a run to end. `interrupted` means its process died without recording an outcome. */
export async function waitForRun(
  runId: string, options: { timeoutMs?: number; dataDir?: string } = {},
): Promise<{ record: RunRecord | undefined; state: RunRecord["status"] | "interrupted" | "missing" }> {
  const dir = runsDir(options.dataDir);
  const store = new FileRunStore(dir);
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  for (;;) {
    // Read the lock first. A run that ends in between then shows its final record, not a false interruption.
    const held = await isRunLockHeld(dir, runId);
    const record = await store.get(runId);
    if (!record) return { record, state: "missing" };
    if (record.lastResume && !held) {
      // The record keeps the earlier completed result, which is not the outcome of the resume.
      const { status, error } = record.lastResume;
      const { result: _earlier, ...rest } = record;
      return { record: { ...rest, ...(error !== undefined ? { error } : {}) }, state: status };
    }
    if (record.status !== "running") return { record, state: record.status };
    if (!held) return { record, state: "interrupted" };
    if (Date.now() >= deadline) return { record, state: "running" };
    await delay(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** `codex-workflow wait <runId> [--timeout seconds]` */
export async function waitCommand(runId: string | undefined, flags: { json?: boolean; timeout?: string }): Promise<number> {
  const timeout = flags.timeout === undefined ? undefined : Number(flags.timeout);
  if (!runId || !RUN_ID.test(runId) || (timeout !== undefined && !(timeout >= 0))) {
    console.error("Usage: codex-workflow wait <runId> [--timeout SECONDS]");
    return 2;
  }
  const { record, state } = await waitForRun(runId, timeout === undefined ? {} : { timeoutMs: timeout * 1000 });
  if (flags.json) console.log(JSON.stringify({ runId, state, name: record?.name, agents: record?.agentCount, durationMs: record?.durationMs, usage: record?.usage, failures: record?.failures, result: record?.result, error: record?.error }));
  else {
    console.log(`${runId}: ${state}${record?.error ? ` — ${record.error}` : ""}`);
    if (state === "completed") console.log(typeof record?.result === "string" ? record.result : JSON.stringify(record?.result, null, 2));
  }
  return state === "completed" ? 0 : state === "cancelled" ? 130 : state === "running" ? 124 : 1;
}

/** Reads the flag once and clears it, so processes started by agents do not inherit it. */
export function takeNotifyFlag(): boolean {
  const wanted = process.env[NOTIFY_ENV] === "1";
  delete process.env[NOTIFY_ENV];
  return wanted;
}

/** Desktop notice with the name and outcome only. The result may be private. */
export async function notifyFinished(name: string, runId: string, status: string, command = "notify-send"): Promise<void> {
  if (await wake(runId, status)) return;
  if (process.platform !== "linux") return;
  try {
    await promisify(execFile)(command, ["--app-name=codex-workflow", "--", `Workflow ${status}`, `${name} (${runId})`], { timeout: 5000 });
  } catch (error) {
    process.stderr.write(`Desktop notice unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
