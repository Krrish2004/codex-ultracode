import path from "node:path";
import { WorkflowAbortError } from "../errors.js";
import { isMissing, readTrustedFileSync, trustedDirectory } from "../ipc/permissions.js";
import { controlEndpoint, exchangeLocal, listenLocal, type LocalEndpoint } from "../ipc/transport.js";
import { runsDir } from "../paths.js";
import { sanitizeRunId, type RunRecord } from "../run-store.js";
import { projectRoot, workflowSession } from "./ultracode.js";
import { mailboxProject } from "./wake.js";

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

const limits = { timeoutMs: 1500, requestBytes: 32, replyBytes: 128 };

function runEndpoint(dataDir: string, runId: string, create: boolean, owner?: string): LocalEndpoint {
  // Library users can open a controller without a run store. CLI runs publish
  // their owning project and chat in a run record before binding the controller.
  let run: RunRecord | undefined;
  if (runId && runId.length <= 180 && sanitizeRunId(runId) === runId && runId !== "." && runId !== "..") {
    try {
      const dir = path.resolve(runsDir(dataDir));
      const file = path.join(dir, runId + ".json");
      if (process.platform !== "win32") trustedDirectory(dir, "owner-write");
      // On Windows the file check covers ancestor ACLs and reparse points.
      run = JSON.parse(readTrustedFileSync(file, "owner-write", 32 * 1024 * 1024).toString("utf8"));
      if (!run || (run.runId !== undefined && run.runId !== runId) ||
          typeof run.cwd !== "string" || !path.isAbsolute(run.cwd) ||
          (run.workflowSession !== undefined && typeof run.workflowSession !== "string")) {
        throw new Error("Invalid workflow control identity");
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  const project = run?.cwd && projectRoot(run.cwd);
  const session = run?.workflowSession ?? (run ? undefined : workflowSession());
  if (!create && run) {
    // MCP may supply the thread in request metadata instead of the process
    // environment. In that case its ownRun check has already scoped the request.
    const scoped = !!process.env.CODEX_THREAD_ID || session?.startsWith("launcher:");
    const caller = owner ?? (scoped ? workflowSession() : undefined);
    const runtime = process.env.CODEX_ULTRA_RUNTIME;
    if ((session && caller && caller !== session) || (runtime && project !== mailboxProject(runtime))) {
      throw new Error("Workflow control identity does not match this project or thread");
    }
  }
  return controlEndpoint(dataDir, runId, create, JSON.stringify([project ?? null, session ?? null]));
}

function isControlState(state: unknown): state is ControlState {
  return state === "running" || state === "paused" || state === "cancelling";
}

async function request(endpoint: LocalEndpoint, action: ControlAction): Promise<ControlState> {
  const state = await exchangeLocal(endpoint, action, limits);
  if (isControlState(state)) return state;
  throw new Error("Invalid workflow control response");
}

export async function controlRun(dataDir: string, runId: string, action: ControlAction, owner?: string): Promise<ControlState> {
  return request(runEndpoint(dataDir, runId, false, owner), action);
}

export async function readRunOverview(dataDir: string, runId: string, owner?: string): Promise<RunOverview> {
  const endpoint = runEndpoint(dataDir, runId, false, owner);
  const response = await exchangeLocal(endpoint, "overview", limits);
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
export async function controlAgent(dataDir: string, runId: string, index: number, action: AgentAction, owner?: string): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 1) throw new Error("Invalid agent index");
  if (action !== "stop" && action !== "restart") throw new Error("Invalid agent control action");
  const response = await exchangeLocal(runEndpoint(dataDir, runId, false, owner), `agent:${action}:${index}`, limits);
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

export async function openControl(
  dataDir: string,
  runId: string,
  onCancel: () => void,
  controls?: AgentControls,
  allowAgentRestart = true,
  getMetrics?: () => RunMetrics,
): Promise<RunControl> {
  const endpoint = runEndpoint(dataDir, runId, true);
  let state: ControlState = "running";
  const waiters = new Set<() => void>();
  function update(next: ControlState): void {
    if (state === "cancelling" || state === next) return;
    state = next;
    if (next !== "paused") for (const wake of waiters) wake();
  }

  const stopListening = await listenLocal(endpoint, limits, (action) => {
    if (action === "overview") return JSON.stringify({ state, metrics: getMetrics?.() });
    const agentAction = parseAgentAction(action);
    if (agentAction) {
      if (state === "cancelling") return state;
      if (!controls) return "unavailable";
      if (agentAction.action === "restart" && !allowAgentRestart) return "restart-disabled";
      return controls.applyWithStatus(runId, agentAction.index, agentAction.action);
    }

    const cancel = action === "cancel" && state !== "cancelling";
    if (action === "pause") update("paused");
    else if (action === "continue") update("running");
    else if (action === "cancel") update("cancelling");
    else if (action !== "status") return;
    // Let the transport enqueue the acknowledgement before cancelling the run.
    if (cancel) queueMicrotask(onCancel);
    return state;
  });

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
      return stopListening();
    },
  };
}
