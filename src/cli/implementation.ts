import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { JsonSchema, WorkflowAgentCall, WorkflowAgentMeta, WorkflowRunnerResolver } from "../types.js";
import { GitStage } from "./git-stage.js";
import { savePatch } from "./patch.js";

interface Task {
  id: string;
  instruction: string;
  files: string[];
}

interface Review {
  approved: boolean;
  summary: string;
  repairTask: string | null;
}

interface Diff {
  patch: Buffer;
  files: string[];
}

interface Check {
  passed: boolean;
  detail: string;
  stdout: string;
  stderr: string;
}

type AgentMeta = (meta: WorkflowAgentMeta) => void;
type ResolveAt = (dir: string) => WorkflowRunnerResolver;

const MAX_TASKS = 3;
const MAX_TASK_FILES = 32;
const MAX_TEXT_SIZE = 4_000;
const CHECK_TIMEOUT_MS = 120_000;
const CHECK_OUTPUT_BYTES = 64 * 1024;
const CHECK_TERM_GRACE_MS = 400;
const CHECK_KILL_GRACE_MS = 1000;

const planSchema: JsonSchema = {
  type: "object",
  required: ["tasks"],
  additionalProperties: false,
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "instruction", "files"],
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          instruction: { type: "string" },
          files: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

const reviewSchema: JsonSchema = {
  type: "object",
  required: ["approved", "summary", "repairTask"],
  additionalProperties: false,
  properties: {
    approved: { type: "boolean" },
    summary: { type: "string" },
    repairTask: { type: ["string", "null"] },
  },
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectResult(value: unknown, type: string): Record<string, unknown> {
  const raw: unknown = typeof value === "string" && value.length <= 128_000 ? JSON.parse(value) : value;
  if (!record(raw)) throw new Error("Invalid implementation " + type + " response");
  return raw;
}

function boundedText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TEXT_SIZE && Boolean(value.trim());
}

function exactPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !/[\x00-\x1f\x7f\\*?]/.test(value)
    && !/^[a-z]:\//i.test(value)
    && value.split("/").every((segment) => Boolean(segment) && !/^(?:\.|\.\.|\.git)$/i.test(segment));
}

function validatePlan(value: unknown): Task[] {
  const plan = objectResult(value, "plan");
  if (Object.keys(plan).length !== 1 || !Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.length > MAX_TASKS) {
    throw new Error("The implementation plan must contain one to three tasks");
  }
  const tasks: Task[] = [];
  const owners = new Map<string, string>();
  for (const task of plan.tasks as unknown[]) {
    if (!record(task) || Object.keys(task).length !== 3 || typeof task.id !== "string"
      || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(task.id) || tasks.some(({ id }) => id === task.id)
      || !boundedText(task.instruction) || !Array.isArray(task.files)
      || !task.files.length || task.files.length > MAX_TASK_FILES || !task.files.every(exactPath)) {
      throw new Error("The implementation plan contains an invalid task or file path");
    }
    const { id, instruction, files } = task;
    for (const file of files) {
      if (owners.has(file) || [...owners].some(([owned, owner]) =>
        owner !== id && (owned.startsWith(file + "/") || file.startsWith(owned + "/")))) {
        throw new Error("The implementation plan assigns overlapping ownership for " + JSON.stringify(file));
      }
      owners.set(file, id);
    }
    tasks.push({ id, instruction, files });
  }
  return tasks;
}

function validateReview(value: unknown, tasks: Task[]): Review {
  const review = objectResult(value, "review");
  const { approved, summary, repairTask } = review;
  if (Object.keys(review).length !== 3 || typeof approved !== "boolean" || !boundedText(summary) ||
    !(repairTask === null || (typeof repairTask === "string" && !approved && tasks.some(({ id }) => id === repairTask)))) {
    throw new Error("The implementation reviewer returned an invalid verdict");
  }
  return { approved, summary, repairTask };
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

async function runCheck(argv: readonly string[], cwd: string, signal?: AbortSignal): Promise<Check> {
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

/** Holds the worktrees and real diffs for one built-in implementation run. */
export class Implementation {
  private tasks: Task[] = [];
  private readonly changes = new Map<string, Diff>();
  private verdict: Review | undefined;
  private approved: { diff: Diff; check?: Check } | undefined;
  private repaired = false;

  private constructor(
    private readonly stage: GitStage,
    private readonly dataDir: string,
    private readonly runId: string,
    private readonly check: readonly string[] | undefined,
    private readonly resolveAt: ResolveAt,
  ) {}

  static async open(
    cwd: string,
    dataDir: string,
    runId: string,
    check: string[] | undefined,
    resolveAt: ResolveAt,
  ): Promise<Implementation> {
    if (check !== undefined && (!check.length || !check[0]?.trim()
      || check.some((argument) => typeof argument !== "string" || argument.includes("\0")))) {
      throw new Error("The implementation check must be an argv array with a command");
    }
    return new Implementation(await GitStage.open(cwd), dataDir, runId, check && [...check], resolveAt);
  }

  readonly resolve: WorkflowRunnerResolver = () => ({
    run: async (call, signal, onMeta): Promise<unknown> => {
      signal?.throwIfAborted();
      if (call.options.agentType === "implement:plan") return this.plan(call, signal, onMeta);
      if (call.options.agentType === "implement:review") return this.review(call, signal, onMeta);
      const work = /^implement:(write|repair):([a-z0-9-]+)$/.exec(call.options.agentType ?? "");
      if (work) return this.write(work[2]!, work[1] === "repair", call, signal, onMeta);
      throw new Error("Unknown implementation agent role");
    },
  });

  private async delegate(
    dir: string,
    call: WorkflowAgentCall,
    signal?: AbortSignal,
    onMeta?: AgentMeta,
    schema?: JsonSchema,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const options = schema ? { ...call.options, schema } : call.options;
    const result = await this.resolveAt(dir)(options).run({ ...call, options }, signal, onMeta);
    signal?.throwIfAborted();
    return result;
  }

  private async plan(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: AgentMeta): Promise<unknown> {
    const dir = await this.stage.checkout();
    const raw = await this.delegate(dir, call, signal, onMeta, planSchema);
    this.tasks = validatePlan(raw);
    return { ready: true, tasks: this.tasks };
  }

  private async write(id: string, repair: boolean, call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: AgentMeta): Promise<unknown> {
    const task = this.tasks.find((candidate) => candidate.id === id);
    if (!task) throw new Error("Implementation writer has no planned task");
    const prior = this.changes.get(id);
    if ((!repair && prior) || (repair && (this.repaired || !prior || this.verdict?.repairTask !== id))) {
      throw new Error("Implementation writer cannot run for this task");
    }
    const dir = await this.stage.checkout();
    if (repair && prior) await this.stage.merge(dir, prior.patch);
    const raw = await this.delegate(dir, call, signal, onMeta);
    if (raw === null || raw === undefined) throw new Error("Implementation writer " + id + " returned no result");
    const diff = await this.stage.diff(dir);
    signal?.throwIfAborted();
    if (diff.files.some((file) => !task.files.includes(file))) {
      throw new Error("Implementation writer " + id + " changed files outside its ownership");
    }
    if (!diff.files.length || (repair && prior?.patch.equals(diff.patch))) {
      throw new Error("Implementation writer " + id + " produced no patch");
    }
    this.changes.set(id, diff);
    if (repair) this.repaired = true;
    return { completed: true, files: diff.files };
  }

  private async review(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: AgentMeta): Promise<Review> {
    this.approved = undefined;
    const dir = await this.stage.checkout();
    const changed: string[] = [];
    for (const task of this.tasks) {
      const change = this.changes.get(task.id);
      if (!change) throw new Error("Implementation task " + task.id + " has no patch to review");
      await this.stage.merge(dir, change.patch);
      changed.push(...change.files);
    }
    const diff = await this.stage.diff(dir);
    if (!diff.files.length || diff.files.length !== changed.length || diff.files.some((file) => !changed.includes(file))) {
      throw new Error("The integrated patch does not match the writers' files");
    }
    signal?.throwIfAborted();
    const check = this.check ? await runCheck(this.check, dir, signal) : undefined;
    signal?.throwIfAborted();
    if (!(await this.stage.diff(dir)).patch.equals(diff.patch)) {
      throw new Error("The implementation check modified the integrated patch");
    }
    const evidence = { base: this.stage.base, files: diff.files, check: check?.detail ?? null };
    const raw = await this.delegate(dir, {
      ...call, prompt: call.prompt + "\nIntegration evidence: " + JSON.stringify(evidence),
    }, signal, onMeta, reviewSchema);
    if (!(await this.stage.diff(dir)).patch.equals(diff.patch)) {
      throw new Error("The implementation reviewer modified the integrated patch");
    }
    signal?.throwIfAborted();
    const verdict = validateReview(raw, this.tasks);
    if (check && !check.passed) {
      const summary = "Implementation check failed with " + check.detail + ". " + verdict.summary;
      this.verdict = { ...verdict, approved: false, summary };
    } else {
      this.verdict = verdict;
    }
    if (this.verdict.approved) this.approved = { diff, ...(check ? { check } : {}) };
    return this.verdict;
  }

  async finish(result: unknown): Promise<unknown> {
    if (!this.approved || !record(result) || result.approved !== true) {
      throw new Error("Implementation did not produce a verified patch");
    }
    const { diff, check } = this.approved;
    const patch = await savePatch(this.dataDir, this.runId, this.stage.root, this.stage.base, diff.patch, diff.files, true);
    return { ...result, patch, ...(check ? { check } : {}) };
  }

  async close(): Promise<void> {
    await this.stage.close();
  }
}
