import { EFFORTS, type AgentChoice, type AgentSettings } from "./agent-settings.js";
import type { AgentControls } from "./cli/control.js";

export interface WorkflowMetaPhase {
  title: string;
  detail?: string;
  model?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  title?: string;
  whenToUse?: string;
  phases?: WorkflowMetaPhase[];
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema | JsonSchema[];
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  enum?: JsonValue[];
  const?: JsonValue;
  description?: string;
  [key: string]: unknown;
}

export const EFFORT_LEVELS = ["minimal", ...EFFORTS] as const;
export type SandboxLevel = "read-only" | "workspace-write" | "danger-full-access";

/** Per-agent limits. They can only narrow what the provider already allows. */
export interface AgentAccess {
  sandbox?: SandboxLevel;
  network?: boolean;
  webSearch?: boolean;
  /** `false` disables every configured MCP server. A list keeps only the named servers. */
  mcp?: boolean | string[];
}

/** Handle returned by `context()`. The hash identifies the exact shared text. */
export interface ContextRef {
  name: string;
  hash: string;
}

export interface ContextPackSpec {
  name: string;
  files: string[];
  purpose?: string;
  maxWords?: number;
  provider?: string;
  model?: string;
  effort?: string;
  phase?: string;
}

/** Token counts for one agent or run. `input` includes cached and cache-write tokens. */
export interface AgentUsage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  costUsd?: number;
}

/** USD per million tokens. */
export interface UsagePricing {
  input: number;
  cachedInput: number;
  cacheWrite?: number;
  output: number;
}

export interface AgentDefinition {
  name: string;
  instructions: string;
  readOnly: boolean;
  model?: string;
  effort?: string;
  hash: string;
}

export type AgentTypeResolver = (name: string) => Promise<AgentDefinition | undefined>;

export interface WorkflowAgentOptions {
  /** Reasoning effort for this call. Overrides the provider's setting. */
  effort?: string;
  /** Shared text, or a pack from `context()`, placed at the start of the prompt. */
  context?: string | ContextRef;
  /** Start from a session that already holds `context`, when the backend supports it. */
  fork?: boolean;
  access?: AgentAccess;
  label?: string;
  phase?: string;
  schema?: JsonSchema;
  model?: string;
  /**
   * Selects which configured provider (or alias) handles this agent — resolved against the provider
   * config (`--config`). When omitted, `model` may route to a provider; otherwise the run default /
   * anonymous backend is used. See {@link WorkflowRunnerResolver}.
   */
  provider?: string;
  isolation?: "worktree" | "remote" | string;
  agentType?: string;
}

export interface WorkflowAgentCall {
  prompt: string;
  options: WorkflowAgentOptions;
  index: number;
  phase?: string;
  runId: string;
  cacheKey: string;
  /** Operator-selected model, distinct from a portable workflow routing hint. */
  modelOverride?: string;
  /** Operator-selected automatic compaction threshold for Codex. */
  autoCompactTokens?: number;
  /** Resolved text of `options.context`. */
  sharedContext?: string;
  /** Session that already holds the shared context. */
  forkFrom?: string;
  definition?: AgentDefinition;
}

/** Metadata a runner can report back mid-run (e.g. the Codex session/thread id). */
export interface WorkflowAgentMeta {
  /** Runner/backend identifier, e.g. "codex" or "gemini". */
  backend?: string;
  sessionId?: string;
  /** Real output tokens this agent spent, when the runner can report them (feeds `budget`). */
  outputTokens?: number;
  usage?: AgentUsage;
  /** The model has begun to respond, so its prompt prefix is available to other calls. */
  responding?: boolean;
  /** A non-fatal problem worth showing in the run log. */
  warning?: string;
  /** Path of an isolation worktree this agent ran in, reported when it is preserved for review. */
  worktreePath?: string;
  /** True when the worktree had changes and was kept on disk instead of being removed. */
  worktreePreserved?: boolean;
}

/** A single agent that failed after exhausting its retries (collected onto the run result). */
export interface AgentFailure {
  label: string;
  phase?: string;
  /** 1-based ordinal assigned by the runtime. */
  index: number;
  /** Stable journal cache key for this agent. */
  key: string;
  /** Number of attempts made before giving up. */
  attempts: number;
  /** Last error message. */
  error: string;
}

interface AgentRouting {
  /** Resolve settings without opening a session. Cached calls use their recorded options instead. */
  resolveOptions?(options: WorkflowAgentOptions, choice: AgentChoice): WorkflowAgentOptions;
}

export interface WorkflowAgentRunner extends AgentRouting {
  run(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: (meta: WorkflowAgentMeta) => void): Promise<unknown>;
  /** This backend sends `responding`, so calls sharing a context can wait for the first one to warm the cache. */
  readonly reportsResponding?: boolean;
  /** Ask the same session to correct a structured result that failed validation. */
  repair?(call: WorkflowAgentCall, sessionId: string, problem: string, signal?: AbortSignal, onMeta?: (meta: WorkflowAgentMeta) => void): Promise<unknown>;
  /** Open a session holding only the shared context, and return its id for forking. */
  prime?(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: (meta: WorkflowAgentMeta) => void): Promise<string>;
}

/**
 * Picks the {@link WorkflowAgentRunner} for a single `agent()` call from its (normalized) options —
 * the hook behind per-agent provider/model routing. Called once per uncached agent (after the journal
 * cache check), so a thrown error (unknown provider, ambiguous model) hard-fails the run rather than
 * becoming a retryable `null`. A plain runner is accepted anywhere this is, and wrapped as `() => runner`.
 */
export interface WorkflowRunnerResolver extends AgentRouting {
  (options: WorkflowAgentOptions): WorkflowAgentRunner;
}

/** A reference to another workflow, as accepted by the in-script `workflow()` primitive. */
export type WorkflowRef = string | { scriptPath: string };

/** Resolves a `workflow(nameOrRef)` reference to its source for nested execution. */
export type WorkflowResolver = (ref: WorkflowRef) => Promise<{ script: string; name: string }>;

export interface WorkflowBudget {
  total: number | null;
  spent(): number;
  remaining(): number;
}

export interface WorkflowProgressAgent {
  observedAt?: number;
  type: "agent";
  backend?: string;
  model?: string;
  effort?: string;
  label: string;
  phase?: string;
  state: "started" | "completed" | "cached" | "failed" | "skipped";
  /** Prompt/options are included on live started events so the viewer can open running agents. */
  prompt?: string;
  options?: WorkflowAgentOptions;
  result?: unknown;
  error?: string;
  /** 1-based ordinal assigned by the runtime; lets the viewer key live agent cards. */
  index?: number;
  /** Stable journal cache key for this agent — lets the viewer match a live node to its journal entry. */
  key?: string;
  /** Backend session/thread id once known. */
  sessionId?: string;
  usage?: AgentUsage;
}

export interface WorkflowProgressPhase {
  type: "phase";
  title: string;
}

export interface WorkflowProgressLog {
  type: "log";
  message: string;
}

export type WorkflowProgressEvent = WorkflowProgressAgent | WorkflowProgressPhase | WorkflowProgressLog;

export interface WorkflowRunOptions {
  agentSettings?: AgentSettings;
  args?: unknown;
  cwd?: string;
  /** A single runner, or a per-agent {@link WorkflowRunnerResolver} for provider/model routing. */
  runner: WorkflowAgentRunner | WorkflowRunnerResolver;
  runId?: string;
  concurrency?: number;
  maxAgents?: number;
  /** Total attempts per agent (1 = no retry). Defaults to 3. On exhaustion agent() returns null. */
  agentMaxAttempts?: number;
  tokenBudget?: number | null;
  signal?: AbortSignal;
  /** Wait for permission to dispatch a new agent or retry. Active attempts keep running. */
  waitUntilRunning?: (signal: AbortSignal) => Promise<void>;
  /** Registry used by the live control socket to interrupt individual agent attempts. */
  agentControls?: AgentControls;
  /** Receives the run's total usage each time it grows, including failed attempts. */
  onUsage?: (total: AgentUsage) => void;
  onProgress?: (event: WorkflowProgressEvent) => void;
  journal?: WorkflowJournal;
  bunPath?: string;
  /**
   * Maximum time the Bun workflow child may sit idle while not waiting on parent-run agent/workflow
   * requests. Set to null or <= 0 to disable. Defaults to 5 minutes.
   */
  workflowIdleTimeoutMs?: number | null;
  /** Resolves nested `workflow(nameOrRef)` calls. Without it, `workflow()` throws at runtime. */
  resolveWorkflow?: WorkflowResolver;
  /** Loads instructions for `agent({ agentType })`. */
  resolveAgentType?: AgentTypeResolver;
  /** Where context packs are kept between runs. Without it they last for one run. */
  contextDir?: string;
  /** Where `handoff()` stores full reports. Without it reports are passed through whole. */
  reportDir?: string;
  /** Reject clocks, randomness, imports and host access in workflow scripts. */
  strict?: boolean;
  /** Serves the in-script `board` primitive. */
  board?: (action: string, payload: unknown) => Promise<unknown>;
}

export interface WorkflowRunResult<T = unknown> {
  meta: WorkflowMeta;
  result: T;
  logs: string[];
  phases: string[];
  agentCount: number;
  durationMs: number;
  runId: string;
  cacheHits: number;
  /** Agents that failed after exhausting retries (each returned null to the script). */
  failures: AgentFailure[];
  usage: AgentUsage;
}

export interface ParsedWorkflow {
  meta: WorkflowMeta;
  body: string;
}

export interface WorkflowJournalEntry {
  key: string;
  runId: string;
  /** Runner/backend identifier, when known. Historical entries may omit it and are treated as Codex. */
  backend?: string;
  prompt: string;
  options: WorkflowAgentOptions;
  result: unknown;
  createdAt: number;
  /** Codex session/thread id for this agent, when the runner reported one. */
  sessionId?: string;
}

export interface WorkflowJournal {
  /** The runtime supplies the 1-based call index for journals that replay ordered results. */
  get(runId: string, key: string, index?: number): Promise<WorkflowJournalEntry | undefined> | WorkflowJournalEntry | undefined;
  put(entry: WorkflowJournalEntry): Promise<void> | void;
}
