import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowAbortError, WorkflowInputError } from "./errors.js";

const events = ["WorkflowStart", "WorkflowStop", "WorkflowError", "AgentStart", "AgentStop", "AgentError", "UsageLimit"] as const;
type Event = typeof events[number];
type Commands = Partial<Record<Event, [string, ...string[]]>>;
type Details = Record<string, unknown>;

// The CLI owns completion after saving the result (including implementation checks).
// Pass its snapshot through the controller without persisting commands or using global run IDs.
export const cliHooks = new AsyncLocalStorage<WorkflowHooks | null>();

async function readCommands(home: string): Promise<Commands | undefined> {
  const dir = path.join(home, ".codex-workflow");
  const file = path.join(dir, "hooks.json");
  let raw: string;
  try {
    const info = await lstat(file);
    const parent = await lstat(dir);
    const uid = process.getuid?.();
    if (!info.isFile() || !parent.isDirectory() || info.size > 65536 ||
        (uid !== undefined && [info, parent].some(s => s.uid !== uid || (s.mode & 0o022) !== 0))) {
      throw new WorkflowInputError("Untrusted ~/.codex-workflow/hooks.json or parent directory");
    }
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value) &&
        Object.entries(value).every(([key, argv]) => events.includes(key as Event) &&
          Array.isArray(argv) && argv.length && argv.every(arg => typeof arg === "string" && !arg.includes("\0")) &&
          path.isAbsolute(argv[0]))) return Object.keys(value).length ? value : undefined;
  } catch {
    // Do not print parser excerpts, which can contain private command arguments.
  }
  throw new WorkflowInputError("Invalid ~/.codex-workflow/hooks.json. Expected event names mapped to absolute command arrays.");
}

function invoke([file, ...args]: [string, ...string[]], home: string, payload: Details, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: home, env: { HOME: home, PATH: process.platform === "win32" ? process.env.SystemRoot : "/usr/bin:/bin" },
      stdio: ["pipe", "ignore", "ignore"], timeout: 5000, killSignal: "SIGKILL", signal,
    });
    child.stdin.on("error", () => {}); // A hook can decide without reading stdin.
    child.stdin.end(JSON.stringify(payload) + "\n");
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("hook failed")));
  });
}

export class WorkflowHooks {
  private readonly limits = new Map<string, Promise<void>>();
  private finished = false;

  private constructor(private commands: Commands, private home: string, readonly runId: string, private cwd: string) {}

  static async start(runId: string, cwd: string, details: Details, signal?: AbortSignal): Promise<WorkflowHooks | undefined> {
    // CODEX_WORKFLOW_HOME can point into an untrusted checkout.
    const home = os.homedir();
    if (!path.isAbsolute(home)) throw new WorkflowInputError("Hook discovery requires an absolute home directory");
    const commands = await readCommands(home);
    if (!commands) return;
    const hooks = new WorkflowHooks(commands, home, runId, cwd);
    await hooks.emit("WorkflowStart", details, signal);
    return hooks;
  }

  get checksAgent(): boolean { return !!this.commands.AgentStart; }

  async emit(event: Event, details: Details, signal?: AbortSignal): Promise<void> {
    const argv = this.commands[event];
    if (!argv) return;
    try {
      await invoke(argv, this.home, { ...details, event, runId: this.runId, cwd: this.cwd }, signal);
    } catch {
      if (event === "WorkflowStart" || event === "AgentStart") {
        if (signal?.aborted) throw new WorkflowAbortError();
        throw new WorkflowInputError(event + " hook denied execution or failed");
      }
      console.error("warning: %s hook failed", event);
    }
  }

  limit(kind: "maxAgents" | "tokenBudget", limit: number, used: number): void {
    if (!this.commands.UsageLimit || this.limits.has(kind)) return;
    this.limits.set(kind, this.emit("UsageLimit", { kind, limit, used }));
  }

  async finish(status: string): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await Promise.all(this.limits.values());
    await this.emit(status === "completed" || status === "partial" ? "WorkflowStop" : "WorkflowError", { status });
  }
}
