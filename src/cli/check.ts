import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { WorkflowInputError } from "../errors.js";

export interface Check {
  passed: boolean;
  detail: string;
  stdout: string;
  stderr: string;
}

export const CHECK_TIMEOUT_MS = 120_000;
const CHECK_OUTPUT_BYTES = 64 * 1024;
const CHECK_TERM_GRACE_MS = 400;
const CHECK_KILL_GRACE_MS = 1000;

/** Parses a check given as a JSON argument array, such as `["npm","test"]`. */
export function parseCheckArgv(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!isCheckArgv(parsed)) throw new WorkflowInputError('--check requires an argument array such as \'["npm","test"]\'.');
  return parsed;
}

export function isCheckArgv(value: unknown): value is string[] {
  return Array.isArray(value) && typeof value[0] === "string" && Boolean(value[0].trim()) &&
    value.every((arg) => typeof arg === "string" && !arg.includes("\0"));
}

function signalCheck(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false;
  const target = process.platform === "win32" ? child.pid : -child.pid;
  try {
    return process.kill(target, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitForCheckGroup(child: ChildProcess, duration: number): Promise<boolean> {
  const until = performance.now() + duration;
  while (signalCheck(child, 0)) {
    if (performance.now() >= until) return false;
    await delay(25);
  }
  return true;
}

async function terminateCheck(child: ChildProcess): Promise<void> {
  try {
    if (signalCheck(child, "SIGTERM") && !await waitForCheckGroup(child, CHECK_TERM_GRACE_MS)) {
      signalCheck(child, "SIGKILL");
      if (!await waitForCheckGroup(child, CHECK_KILL_GRACE_MS)) {
        throw new Error("check process group remained present after SIGKILL");
      }
    }
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

function captureCheckOutput(stream: Readable, exceeded: () => void): () => string {
  const chunks: Buffer[] = [];
  let remaining = CHECK_OUTPUT_BYTES;
  stream.on("data", (chunk: Buffer) => {
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    remaining -= chunk.length;
    if (remaining < 0) exceeded();
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

/** Runs a check without a shell. Kills its whole process group on timeout, abort or excess output. */
export async function runCheck(argv: readonly string[], cwd: string, signal?: AbortSignal): Promise<Check> {
  signal?.throwIfAborted();
  const [program, ...args] = argv;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const child = spawn(program!, args, { cwd, env, detached: process.platform !== "win32", shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let spawnError: NodeJS.ErrnoException | undefined;
  child.once("error", (error) => { spawnError = error; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  let stopReason: string | undefined;
  let stopComplete!: () => void;
  const stopped = new Promise<void>((resolve) => { stopComplete = resolve; });
  const stop = (reason: string): void => {
    if (stopReason !== undefined) return;
    stopReason = reason;
    void terminateCheck(child).catch((error: unknown) => {
      stopReason += "; termination failed: " + String(error);
    }).finally(stopComplete);
  };
  const abort = () => stop("cancelled");
  const exceeded = () => stop("output exceeds " + CHECK_OUTPUT_BYTES + " bytes");
  const stdout = captureCheckOutput(child.stdout, exceeded);
  const stderr = captureCheckOutput(child.stderr, exceeded);
  const timer = setTimeout(() => stop("timed out after " + CHECK_TIMEOUT_MS / 1000 + " seconds"), CHECK_TIMEOUT_MS);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([closed, stopped]);
    if (!stopReason && signalCheck(child, 0)) stop("left background processes running");
    if (stopReason) {
      await stopped;
      if (!result && !await Promise.race([closed, delay(CHECK_KILL_GRACE_MS, undefined, { ref: false })])) {
        child.unref();
        stopReason += "; timed out waiting for the check process to exit";
      }
    }
    const detail = stopReason ?? (spawnError ? spawnError.code ?? spawnError.message
      : result?.signal ? "terminated by " + result.signal : "exit code " + result?.code);
    return { passed: !stopReason && !spawnError && result?.code === 0, detail, stdout: stdout(), stderr: stderr() };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
