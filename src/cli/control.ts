import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkflowAbortError } from "../errors.js";

export type ControlAction = "pause" | "continue" | "cancel" | "status";
export type ControlState = "running" | "paused" | "cancelling";
interface RunMetrics {
  finished: number;
  agents: number;
  tokens: number;
}
interface RunOverview {
  state: ControlState;
  metrics?: RunMetrics;
}
export type AgentAction = "stop" | "restart";
type AgentActionStatus = "ok" | "inactive" | "restart-limit";
type InterruptAttempt = (action: AgentAction) => AgentActionStatus;

export interface RunControl {
  waitUntilRunning(signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

interface ActiveAttempt {
  readonly signal: AbortSignal;
  readonly action: AgentAction | undefined;
  finish(): void;
}

/** Tracks only dispatched runner attempts, scoped to a run and its 1-based agent index. */
export class AgentControls {
  private readonly runs = new Map<string, Map<number, InterruptAttempt>>();

  begin(runId: string, index: number, runSignal: AbortSignal, restartAllowed = true): ActiveAttempt {
    const agents = this.runs.get(runId) ?? new Map<number, InterruptAttempt>();
    if (agents.has(index)) throw new Error(`Agent ${index} already has an active attempt`);
    this.runs.set(runId, agents);

    const controller = new AbortController();
    const signal = AbortSignal.any([runSignal, controller.signal]);
    let action: AgentAction | undefined;
    const interrupt: InterruptAttempt = (next) => {
      if (signal.aborted) return "inactive";
      if (next === "restart" && !restartAllowed) return "restart-limit";
      action = next;
      controller.abort();
      return "ok";
    };
    agents.set(index, interrupt);

    return {
      signal,
      get action() { return action; },
      finish: () => {
        if (agents.get(index) !== interrupt) return;
        agents.delete(index);
        if (agents.size === 0) this.runs.delete(runId);
      },
    };
  }

  apply(runId: string, index: number, action: AgentAction): boolean {
    return this.applyWithStatus(runId, index, action) === "ok";
  }

  applyWithStatus(runId: string, index: number, action: AgentAction): AgentActionStatus {
    return this.runs.get(runId)?.get(index)?.(action) ?? "inactive";
  }
}

const TIMEOUT_MS = 1500;
const MAX_PATH_BYTES = 103;
const MAX_MESSAGE_BYTES = 32;

// A private directory protects the IPC endpoint even with a permissive process umask.
// Hash the full path and id so long paths and arbitrary run names cannot alias a socket.
async function socketPath(dataDir: string, runId: string, create: boolean): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Workflow controls require Unix domain sockets");
  if (create) await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const root = await realpath(dataDir);
  const name = createHash("sha256").update(root).update("\0").update(runId).digest("hex").slice(0, 32) + ".sock";
  let dir = path.join(root, "control");
  if (Buffer.byteLength(path.join(dir, name)) > MAX_PATH_BYTES) {
    dir = path.join(tmpdir(), "codex-workflow-" + uid);
    // macOS commonly has a per-user TMPDIR longer than the socket limit.
    if (process.platform === "darwin" && Buffer.byteLength(path.join(dir, name)) > MAX_PATH_BYTES) {
      dir = path.join("/tmp", "codex-workflow-" + uid);
    }
  }
  const endpoint = path.join(dir, name);
  if (Buffer.byteLength(endpoint) > MAX_PATH_BYTES) throw new Error("Workflow control socket path is too long");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error("Expected a private workflow control directory at " + dir);
  }
  return endpoint;
}

// One short message per direction, delimited by the sender closing its write half.
function receive(socket: Socket, complete: (message: string) => void, maxBytes = MAX_MESSAGE_BYTES): void {
  let text = "";
  socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("Workflow control timed out")));
  socket.on("data", (chunk: Buffer) => {
    if (text.length + chunk.length > maxBytes) {
      socket.destroy(new Error("Invalid workflow control message"));
      return;
    }
    text += chunk.toString("latin1");
  });
  socket.once("end", () => complete(text));
}

function exchange(endpoint: string, message: string, maxReplyBytes?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint, () => socket.end(message));
    socket.once("error", reject);
    receive(socket, resolve, maxReplyBytes);
  });
}

function isControlState(state: unknown): state is ControlState {
  return state === "running" || state === "paused" || state === "cancelling";
}

async function request(endpoint: string, action: ControlAction): Promise<ControlState> {
  const state = await exchange(endpoint, action);
  if (isControlState(state)) return state;
  throw new Error("Invalid workflow control response");
}

export async function controlRun(dataDir: string, runId: string, action: ControlAction): Promise<ControlState> {
  return request(await socketPath(dataDir, runId, false), action);
}

export async function readRunOverview(dataDir: string, runId: string): Promise<RunOverview> {
  const endpoint = await socketPath(dataDir, runId, false);
  const response = await exchange(endpoint, "overview", 128);
  // Older runs close the connection without a reply for an unknown command.
  if (!response) return { state: await request(endpoint, "status") };
  const { state, metrics } = JSON.parse(response);
  if (!isControlState(state)) throw new Error("Invalid workflow overview response");
  return {
    state,
    ...(metrics && [metrics.finished, metrics.agents, metrics.tokens].every(value => Number.isSafeInteger(value) && value >= 0)
      && metrics.finished <= metrics.agents && { metrics }),
  };
}

/** Acknowledges that the active attempt accepted an interruption. */
export async function controlAgent(dataDir: string, runId: string, index: number, action: AgentAction): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 1) throw new Error("Invalid agent index");
  if (action !== "stop" && action !== "restart") throw new Error("Invalid agent control action");
  const response = await exchange(await socketPath(dataDir, runId, false), `agent:${action}:${index}`);
  if (response === "ok") return;
  if (response === "inactive") throw new Error(`Agent ${index} has no active attempt accepting controls`);
  if (response === "cancelling") throw new Error("Workflow is cancelling");
  if (response === "unavailable") throw new Error("Agent controls are unavailable for this workflow");
  if (response === "restart-disabled") throw new Error("Use implement to start a new implementation run.");
  if (response === "restart-limit") throw new Error(`Agent ${index} reached its manual restart limit`);
  throw new Error("Invalid agent control response");
}

function parseAgentAction(message: string): { action: AgentAction; index: number } | undefined {
  const [prefix, action, indexText, extra] = message.split(":");
  if (prefix !== "agent" || (action !== "stop" && action !== "restart") || extra !== undefined) return;
  const index = Number(indexText);
  if (!Number.isSafeInteger(index) || index < 1 || String(index) !== indexText) return;
  return { action, index };
}

function listen(server: Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

// The CLI holds the per-run lock during setup and teardown. A crashed owner can
// leave a socket inode behind. Only remove it after a refused connection.
async function bind(server: Server, endpoint: string): Promise<void> {
  try {
    await listen(server, endpoint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || !(await lstat(endpoint)).isSocket()) throw error;
    try {
      await request(endpoint, "status");
    } catch (probeError) {
      if ((probeError as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
      await unlink(endpoint);
      return listen(server, endpoint);
    }
    throw error;
  }
}

export async function openControl(
  dataDir: string,
  runId: string,
  onCancel: () => void,
  controls?: AgentControls,
  allowAgentRestart = true,
  getMetrics?: () => RunMetrics,
): Promise<RunControl> {
  const endpoint = await socketPath(dataDir, runId, true);
  let state: ControlState = "running";
  const waiters = new Set<() => void>();
  function update(next: ControlState): void {
    if (state === "cancelling" || state === next) return;
    state = next;
    if (next !== "paused") for (const wake of waiters) wake();
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    // A monitor going away must not terminate the workflow.
    socket.on("error", () => socket.destroy());
    receive(socket, (action) => {
      if (action === "overview") {
        socket.end(JSON.stringify({ state, metrics: getMetrics?.() }));
        return;
      }
      const agentAction = parseAgentAction(action);
      if (agentAction) {
        if (state === "cancelling") socket.end(state);
        else if (!controls) socket.end("unavailable");
        else if (agentAction.action === "restart" && !allowAgentRestart) socket.end("restart-disabled");
        else socket.end(controls.applyWithStatus(runId, agentAction.index, agentAction.action));
        return;
      }

      const cancel = action === "cancel" && state !== "cancelling";
      if (action === "pause") update("paused");
      else if (action === "continue") update("running");
      else if (action === "cancel") update("cancelling");
      else if (action !== "status") return socket.destroy();
      socket.end(state);
      if (cancel) onCancel();
    });
  });
  await bind(server, endpoint);

  let closing: Promise<void> | undefined;
  return {
    async waitUntilRunning(signal) {
      while (state === "paused" && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            waiters.delete(wake);
            signal.removeEventListener("abort", wake);
            resolve();
          };
          waiters.add(wake);
          signal.addEventListener("abort", wake, { once: true });
        });
      }
      if (signal.aborted || state === "cancelling") throw new WorkflowAbortError();
    },
    close() {
      update("cancelling");
      closing ??= new Promise<void>((resolve) => server.close(() => resolve()));
      return closing;
    },
  };
}
