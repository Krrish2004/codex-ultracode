import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseAutoCompactTokens, resolveAgentSettings } from "./agent-settings.js";
import { atomicWriteFile } from "./atomic-file.js";
import { ContextPacks, type InOrder } from "./context-pack.js";
import { WorkflowAbortError, WorkflowAgentCapError, WorkflowBudgetExceededError, WorkflowInputError } from "./errors.js";
import { cliHooks, WorkflowHooks } from "./hooks.js";
import { cloneJournalResult, journalEntryFromCall, workflowAgentCacheKey } from "./journal.js";
import { canRetryProviderLimit, providerLimit } from "./provider-limit.js";
import { parseWorkflowScript } from "./parser.js";
import { PATTERNS_SOURCE } from "./patterns.js";
import { compileAgentSchema, describeSchemaErrors } from "./schema-check.js";
import { assertStrictScript, STRICT_GLOBALS_SOURCE } from "./strict.js";
import { addUsage, EMPTY_USAGE } from "./usage.js";
import { EFFORT_LEVELS } from "./types.js";
import type {
  AgentAccess,
  AgentDefinition,
  AgentUsage,
  ContextRef,
  AgentFailure,
  JsonSchema,
  WorkflowMeta,
  WorkflowAgentCall,
  WorkflowAgentMeta,
  WorkflowAgentOptions,
  WorkflowAgentRunner,
  WorkflowRef,
  WorkflowRunOptions,
  WorkflowRunResult,
  WorkflowRunnerResolver,
} from "./types.js";

const MAX_ITEMS_PER_CALL = 4096;
const MAX_MANUAL_AGENT_RESTARTS = 3;
const MAX_REQUESTED_CONCURRENCY = 256;
/** Longest that calls sharing a context wait for the first one to begin responding. */
const WARM_UP_LIMIT_MS = 60_000;
const DEFAULT_HANDOFF_CHARS = 2000;
const DEFAULT_WORKFLOW_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** Bound the incomplete stdout line held while waiting for the workflow child's next chunk. */
const MAX_CHILD_STDOUT_LINE_CHARS = 32 * 1024 * 1024;
/** Keep only this much of the child's stderr tail for the failure message. */
const MAX_CHILD_STDERR_TAIL_BYTES = 256 * 1024;

interface RuntimeState {
  logs: string[];
  phases: string[];
  agentCount: number;
  nextAgentIndex: number;
  cacheHits: number;
  spent: number;
  failures: AgentFailure[];
  usage: AgentUsage;
}

interface ChildRequestMessage {
  kind: "request";
  id: number;
  type: string;
  payload: {
    prompt?: unknown;
    options?: unknown;
    nameOrRef?: unknown;
    args?: unknown;
    depth?: unknown;
    action?: unknown;
    value?: unknown;
  };
}

interface ChildEventMessage {
  kind: "event";
  type: "phase" | "log";
  payload: Record<string, unknown>;
}

interface ChildResultMessage {
  kind: "result";
  value: unknown;
}

interface ChildErrorMessage {
  kind: "error";
  error: {
    message: string;
    stack?: string;
    fatal?: boolean;
  };
}

type ChildMessage = ChildRequestMessage | ChildEventMessage | ChildResultMessage | ChildErrorMessage;

/**
 * Shared per-run state. Created once for the top-level workflow and reused by every nested
 * `workflow()` invocation so that all agents — across the root and nested scripts — share the same
 * concurrency limiter, agent-count cap, token budget, journal, and abort signal.
 */
interface RunContext {
  state: RuntimeState;
  limiter: <T>(fn: () => Promise<T>) => Promise<T>;
  maxAgents: number;
  /** Total attempts per agent (1 = no retry). */
  agentMaxAttempts: number;
  tokenBudget: number | null | undefined;
  bunPath: string;
  cwd: string;
  /** Internal controller; aborted once the root workflow settles to cancel any leaked agents. */
  internalAbort: AbortController;
  /** Signal handed to the runner: fires on user cancel OR internal cleanup. */
  agentSignal: AbortSignal;
  /** In-flight runner promises, awaited on teardown so Codex threads stop cleanly. */
  inFlight: Set<Promise<unknown>>;
  options: WorkflowRunOptions;
  emitLog: (message: unknown) => void;
  recordPhase: (title: unknown) => void;
  /** `scope` ends the call early, for example when the nested workflow that made it has ended. */
  runAgent: (prompt: unknown, options?: unknown, scope?: AbortSignal) => Promise<unknown>;
  runNestedWorkflow: (nameOrRef: unknown, args: unknown, callerDepth: number) => Promise<unknown>;
  runService: (type: string, payload: ChildRequestMessage["payload"], scope?: AbortSignal) => Promise<unknown>;
}

interface BunChildOptions {
  bunPath: string;
  cwd: string;
  signal?: AbortSignal;
  idleTimeoutMs: number | null;
  emitLog: (message: unknown) => void;
  recordPhase: (title: unknown) => void;
  /** `scope` ends the call early, for example when the nested workflow that made it has ended. */
  runAgent: (prompt: unknown, options?: unknown, scope?: AbortSignal) => Promise<unknown>;
  runNestedWorkflow: (nameOrRef: unknown, args: unknown, callerDepth: number) => Promise<unknown>;
  runService: RunContext["runService"];
  spent: () => number;
}

interface BunChildRequestHooks {
  requestStarted: () => void;
  requestSettled: () => void;
}

const IPC_PREFIX = "__CODEX_WORKFLOW_IPC__";
const INITIAL_SPENT_ENV = "CODEX_WORKFLOW_INITIAL_SPENT";

export async function runWorkflow<T = unknown>(
  script: string,
  options: WorkflowRunOptions,
): Promise<WorkflowRunResult<T>> {
  const started = Date.now();
  const parsed = parseWorkflowScript(script);
  if (options.strict) assertStrictScript(script);
  const runId = options.runId ?? `wf_${cryptoRandomId()}`;
  const inherited = cliHooks.getStore();
  const managed = inherited === null || inherited?.runId === runId;
  const hooks = managed ? inherited ?? undefined :
    await WorkflowHooks.start(runId, options.cwd ?? process.cwd(), { name: parsed.meta.name, strict: !!options.strict }, options.signal);
  let ctx: RunContext | undefined;
  let completed = false;

  try {
    ctx = createRunContext(options, runId, hooks);
    // The result already crossed the Bun-child IPC boundary as JSON (child-side `assertNoWorkflowPromises`
    // is the real serializability guard), so it is a fresh, structured-cloneable value — no extra clone here.
    const result = await executeWorkflow(parsed.body, parsed.meta, ctx, options.args, 0, undefined);

    completed = true;
    return {
      meta: parsed.meta,
      result: result as T,
      logs: ctx.state.logs,
      phases: ctx.state.phases,
      agentCount: ctx.state.agentCount,
      durationMs: Date.now() - started,
      runId,
      cacheHits: ctx.state.cacheHits,
      failures: ctx.state.failures,
      usage: ctx.state.usage,
    };
  } finally {
    if (ctx) {
      if (ctx.inFlight.size > 0) {
        ctx.emitLog(`workflow finished with ${ctx.inFlight.size} un-awaited agent(s) still in flight; cancelling them.`);
      }
      ctx.internalAbort.abort();
      await Promise.allSettled([...ctx.inFlight]);
    }
    if (hooks && !managed) {
      await hooks.finish(completed ? (ctx?.state.failures.length ? "partial" : "completed") :
        options.signal?.aborted ? "cancelled" : "failed");
    }
  }
}

function createRunContext(options: WorkflowRunOptions, runId: string, hooks?: WorkflowHooks): RunContext {
  const state: RuntimeState = { logs: [], phases: [], agentCount: 0, nextAgentIndex: 0, cacheHits: 0, spent: 0, failures: [], usage: EMPTY_USAGE };
  const tokenBudget = options.tokenBudget;
  const autoCompactTokens = parseAutoCompactTokens(options.agentSettings?.autoCompactTokens);
  const limiter = createLimiter(resolveConcurrency(options.concurrency));
  const internalAbort = new AbortController();
  const agentSignal = options.signal ? anySignal([internalAbort.signal, options.signal]) : internalAbort.signal;
  const inFlight = new Set<Promise<unknown>>();
  // A single runner is just a resolver that ignores the options; a function is used as-is for routing.
  const resolveRunner: WorkflowRunnerResolver =
    typeof options.runner === "function"
      ? (options.runner as WorkflowRunnerResolver)
      : () => options.runner as WorkflowAgentRunner;

  const emitLog = (message: unknown) => {
    const text = String(message);
    state.logs.push(text);
    options.onProgress?.({ type: "log", message: text });
  };

  const recordPhase = (title: unknown) => {
    const text = requireString(title, "phase title");
    if (!state.phases.includes(text)) state.phases.push(text);
    options.onProgress?.({ type: "phase", title: text });
  };

  const throwIfAborted = () => {
    if (agentSignal.aborted) throw new WorkflowAbortError();
  };

  const budgetExhausted = () => tokenBudget != null && remainingBudget(tokenBudget, state) <= 0;

  const spend = (tokens: number) => {
    state.spent += tokens;
    if (hooks && tokenBudget != null && budgetExhausted()) {
      hooks.limit("tokenBudget", tokenBudget, state.spent);
    }
  };

  const ctx: RunContext = {
    state,
    limiter,
    maxAgents: options.maxAgents ?? 1000,
    agentMaxAttempts: Math.max(1, Math.trunc(options.agentMaxAttempts ?? 3)),
    tokenBudget,
    bunPath: options.bunPath ?? process.env.BUN_PATH ?? "bun",
    cwd: options.cwd ?? process.cwd(),
    internalAbort,
    agentSignal,
    inFlight,
    options,
    emitLog,
    recordPhase,
    runAgent: () => Promise.reject(new Error("runAgent not initialized")),
    runNestedWorkflow: () => Promise.reject(new Error("runNestedWorkflow not initialized")),
    runService: () => Promise.reject(new Error("runService not initialized")),
  };
  const inOrder = createTurnstile();
  const packs = new ContextPacks(ctx.cwd, options.contextDir, runId, async (prompt, opts, scope, revise) => {
    try {
      return await startAgent(prompt, normalizeAgentOptions(opts), undefined, scope ?? ctx.agentSignal, revise);
    } catch (error) {
      // Same rule as agent(): what rejects here is a cap, budget, abort or routing failure.
      if (error instanceof Error) fatalErrors.add(error);
      throw error;
    }
  }, emitLog, inOrder);
  const warmUp = createWarmUp();
  const cannotFork = new WeakSet<WorkflowAgentRunner>();
  const primed = new WeakMap<WorkflowAgentRunner, Map<string, Promise<string>>>();
  const loggedWarnings = new Set<string>();
  const warnOnce = (message: string) => {
    if (loggedWarnings.has(message)) return;
    loggedWarnings.add(message);
    emitLog(message);
  };
  const recordUsage = (usage: AgentUsage | undefined) => {
    state.usage = addUsage(state.usage, usage);
    options.onUsage?.(state.usage);
  };

  ctx.runAgent = async (prompt: unknown, rawOptions: unknown = {}, scope = ctx.agentSignal) => {
    throwIfAborted();
    const taskPrompt = requireString(prompt, "agent prompt");
    const requested = normalizeAgentOptions(rawOptions);
    // Checked before the call is counted or paid for.
    if (requested.schema !== undefined) compileAgentSchema(requested.schema);
    const { agentType } = requested;
    const { resolveAgentType } = options;
    // Replay matches calls by number, so loading a definition must not change the order they are numbered in.
    return inOrder(agentType && resolveAgentType ? () => resolveAgentType(agentType) : undefined,
      (definition) => startAgent(taskPrompt, requested, definition, scope));
  };

  /** Assigns the call's number before its first await. */
  const startAgent = async (
    taskPrompt: string, requested: WorkflowAgentOptions, definition: AgentDefinition | undefined, runSignal: AbortSignal,
    revise?: () => Promise<string>,
  ): Promise<unknown> => {
    const throwIfAborted = () => {
      if (runSignal.aborted) throw new WorkflowAbortError();
    };
    throwIfAborted();
    const context = typeof requested.context === "string" ? packs.register(requested.context) : requested.context;
    const sharedContext = context ? packs.text(context) : undefined;
    if (requested.fork && !context) throw new WorkflowInputError("agent({ fork: true }) also needs context");
    // A definition fills gaps. Its model is only a routing hint, so it never overrides a chosen provider.
    const agentOptions: WorkflowAgentOptions = {
      ...requested,
      ...(context ? { context } : {}),
      ...(definition?.effort && !requested.effort ? { effort: definition.effort } : {}),
      ...(definition?.model && !requested.model && !requested.provider ? { model: definition.model } : {}),
    };
    if (state.agentCount >= ctx.maxAgents) {
      hooks?.limit("maxAgents", ctx.maxAgents, state.agentCount);
      throw new WorkflowAgentCapError(
        `Workflow agent() call cap reached (${ctx.maxAgents}). This usually means a loop using budget.remaining() never terminates because no token budget was set — remaining() returns Infinity when budget.total is null. Add a hard iteration cap to the loop, or pass a token budget.`,
      );
    }
    if (budgetExhausted()) {
      throw new WorkflowBudgetExceededError("workflow token budget exhausted");
    }

    const assignedPhase = agentOptions.phase;
    state.agentCount++;
    const index = ++state.nextAgentIndex;
    const userLabel = agentOptions.label?.trim();
    const label = userLabel || defaultAgentLabel(assignedPhase, index);
    const authored = withAgentIdentity(agentOptions, label, assignedPhase);
    const choice = resolveAgentSettings(options.agentSettings, index, authored);
    // The cache key excludes an AUTO-generated label: that label embeds `nextAgentIndex`, a run-global
    // arrival-order counter that interleaves nondeterministically when a nested workflow() runs
    // concurrently, so the same logical agent would hash differently across runs and miss the resume
    // cache. A user-set label is part of the caller's identity and stays in the key. The display/journal
    // label keeps its index.
    // An operator override and an unmatched workflow hint may name the same model but run differently.
    const cacheKeyOptions = {
      ...(userLabel ? authored : omitKey(authored, "label")),
      ...((choice.model || choice.effort) && { agentSettings: choice }),
      ...(autoCompactTokens !== undefined && { autoCompactTokens }),
    };
    const keyFor = (text: string) => workflowAgentCacheKey({
      prompt: text, options: cacheKeyOptions, ...(definition ? { definition: definition.hash } : {}),
    });
    let cacheKey = keyFor(taskPrompt);

    let dispatched: Record<string, unknown> | undefined;
    let outcome = "failed";
    const dispatch = async () => {
      throwIfAborted();
      if (options.waitUntilRunning) await options.waitUntilRunning(runSignal);
      throwIfAborted();
      const cached = await options.journal?.get(runId, cacheKey, index);
      throwIfAborted();
      const callOptions = cached
        ? withAgentIdentity(cached.options, label, assignedPhase)
        : options.runner.resolveOptions?.(authored, choice) ?? { ...authored, ...choice };
      const routing = {
        ...(callOptions.model && { model: callOptions.model }),
        ...(callOptions.effort && { effort: callOptions.effort }),
      };
      let liveDetail = { index, key: cacheKey, prompt: taskPrompt, options: callOptions, ...routing };
      options.onProgress?.(agentProgress(label, assignedPhase, "started", liveDetail));
      throwIfAborted();
      if (cached) {
        const result = cloneJournalResult(cached);
        state.cacheHits++;
        // Cache hits cost no new tokens, so they do not move `spent`.
        options.onProgress?.(
          agentProgress(label, assignedPhase, "cached", {
            result,
            index,
            key: cacheKey,
            ...routing,
            options: callOptions,
            ...(cached.backend ? { backend: cached.backend } : {}),
            ...(cached.sessionId ? { sessionId: cached.sessionId } : {}),
          }),
        );
        return result;
      }

      let call: WorkflowAgentCall = {
        prompt: taskPrompt,
        options: callOptions,
        index,
        runId,
        cacheKey,
        ...(choice.model && { modelOverride: choice.model }),
        ...(autoCompactTokens !== undefined && { autoCompactTokens }),
        ...(assignedPhase !== undefined ? { phase: assignedPhase } : {}),
        ...(sharedContext !== undefined ? { sharedContext } : {}),
        ...(definition ? { definition } : {}),
      };
      if (revise) {
        const prompt = await revise();
        cacheKey = keyFor(prompt);
        call = { ...call, prompt, cacheKey };
        liveDetail = { ...liveDetail, key: cacheKey, prompt };
        options.onProgress?.(agentProgress(label, assignedPhase, "started", liveDetail));
        throwIfAborted();
      }

      const maxAttempts = ctx.agentMaxAttempts;
      let runner: WorkflowAgentRunner | undefined;
      let lastMessage = "";
      let attempts = 0;
      let notifiedLimit = false;
      let restarting = false;
      let manualRestarts = 0;
      for (let attempt = 1; attempt <= maxAttempts;) {
        // An operator may pause while the journal is read or during retry backoff.
        if (options.waitUntilRunning) await options.waitUntilRunning(runSignal);
        throwIfAborted();
        if (budgetExhausted()) {
          outcome = "skipped";
          emitLog(`agent ${label} skipped: workflow token budget exhausted`);
          options.onProgress?.(agentProgress(label, assignedPhase, "skipped", { index, key: cacheKey, result: null, ...routing }));
          return null;
        }

        // Gate a logical call once, before any priming, fork or backend work. A slow
        // decision must pass through the pause and budget checks again before dispatch.
        if (!runner) {
          runner = resolveRunner(callOptions);
          if (hooks) {
            const details = { index, label, phase: assignedPhase, provider: callOptions.provider,
              agentType: callOptions.agentType, access: callOptions.access, ...routing };
            if (hooks.checksAgent) {
              try {
                await hooks.emit("AgentStart", details, runSignal);
              } catch (error) {
                options.onProgress?.(agentProgress(label, assignedPhase, "failed", {
                  index, key: cacheKey, ...routing, error: errorMessage(error),
                }));
                throw error;
              }
            }
            dispatched = details;
            if (hooks.checksAgent) continue;
          }
        }
        if (restarting) {
          options.onProgress?.(agentProgress(label, assignedPhase, "started", liveDetail));
        }
        throwIfAborted();

        const activeAttempt = options.agentControls?.begin(
          runId, index, runSignal, manualRestarts < MAX_MANUAL_AGENT_RESTARTS,
        );
        const signal = activeAttempt?.signal ?? runSignal;
        let acceptingMeta = true;
        let workObserved = false;
        let sessionId: string | undefined;
        let backend: string | undefined;
        let outputTokens: number | undefined;
        let usage: AgentUsage | undefined;
        let warm: WarmUpTurn | undefined;
        const onMeta = (meta: WorkflowAgentMeta) => {
          if (!acceptingMeta || signal.aborted) return;
          if (meta.responding || meta.usage || meta.outputTokens || meta.worktreePreserved) workObserved = true;
          if (meta.backend) backend = meta.backend;
          if (meta.sessionId) {
            sessionId = meta.sessionId;
          }
          if (meta.backend || meta.sessionId) {
            options.onProgress?.(
              agentProgress(label, assignedPhase, "started", {
                ...liveDetail,
                ...(backend ? { backend } : {}),
                ...(sessionId ? { sessionId } : {}),
              }),
            );
          }
          // A correction turn reports separately, so counts accumulate within one attempt.
          if (typeof meta.outputTokens === "number") outputTokens = (outputTokens ?? 0) + meta.outputTokens;
          if (meta.usage) usage = addUsage(usage ?? EMPTY_USAGE, meta.usage);
          if (meta.warning) warnOnce(meta.warning);
          if (meta.responding) warm?.ready();
          if (meta.worktreePreserved && meta.worktreePath) {
            emitLog(`agent ${label} worktree preserved at ${meta.worktreePath} (had changes)`);
          }
        };
        let runPromise: Promise<unknown> | undefined;
        let failure: { error: unknown } | undefined;
        let result: unknown;
        try {
          const active = runner;
          runPromise = (async () => {
            const runPlain = async () => {
              // Backends that cannot say when a response begins would only be slowed down by waiting.
              if (context && active.reportsResponding) {
                warm = await warmUp.enter(active, JSON.stringify([context.hash, callOptions.model, callOptions.effort]), signal);
              }
              return active.run(call, signal, onMeta);
            };
            const forkFrom = context && agentOptions.fork && !cannotFork.has(active) ? await primeSession(active, call, signal) : undefined;
            const raw = await (forkFrom === undefined ? runPlain() : active.run({ ...call, forkFrom }, signal, onMeta).catch((error: unknown) => {
              // With a session, the fork itself worked and this is an ordinary failure.
              if (signal.aborted || sessionId || providerLimit(error)) throw error;
              cannotFork.add(active);
              warnOnce(`could not fork a session (${errorMessage(error)}); sending the shared context instead`);
              return runPlain();
            }));
            if (signal.aborted) return undefined;
            workObserved = true; // A throttled repair must never repeat the original task.
            try {
              return normalizeAgentResult(raw, agentOptions.schema);
            } catch (error) {
              // The work is done and only its format is wrong, so correct it in the same session once.
              if (!active.repair || !sessionId || budgetExhausted()) throw error;
              emitLog(`agent ${label} returned an invalid result; asking the same session to correct it: ${errorMessage(error)}`);
              const fixed = await active.repair(call, sessionId, errorMessage(error), signal, onMeta);
              return signal.aborted ? undefined : normalizeAgentResult(fixed, agentOptions.schema);
            }
          })();
          inFlight.add(runPromise);
          result = await runPromise;
        } catch (error) {
          if (!runPromise && !activeAttempt?.action) throw error;
          failure = { error };
        } finally {
          acceptingMeta = false;
          warm?.ready();
          recordUsage(usage);
          activeAttempt?.finish();
          if (runPromise) inFlight.delete(runPromise);
        }

        throwIfAborted();
        if (activeAttempt?.action) {
          spend(outputTokens ?? 0);
          if (activeAttempt.action === "stop") {
            outcome = "stopped";
            options.onProgress?.(agentProgress(label, assignedPhase, "skipped", { index, key: cacheKey, result: null, ...routing }));
            return null;
          }
          // Redispatch through the pause gate after cleanup without consuming an automatic retry.
          manualRestarts++;
          restarting = true;
          continue;
        }
        if (failure) {
          const { error } = failure;
          if (error instanceof WorkflowAbortError) throw error;
          // A completed-but-rejected turn (e.g. AJV validation failure) still burned real tokens; count
          // them so budget-capped loops don't overspend by a multiple across retries.
          spend(outputTokens ?? 0);
          lastMessage = error instanceof Error ? error.message : String(error);
          attempts = attempt;
          const limit = providerLimit(error);
          let delay = retryBackoffMs(attempt);
          if (limit) {
            const retry = limit.retryable && attempt < maxAttempts && !budgetExhausted() &&
              !workObserved && canRetryProviderLimit(runner, call);
            if (hooks && !notifiedLimit) {
              notifiedLimit = true;
              await hooks.emit("UsageLimit", {
                kind: limit.kind, index, provider: callOptions.provider, backend, attempt, retry,
              });
            }
            throwIfAborted();
            if (!retry) break;
            delay = Math.max(delay, limit.retryAfterMs);
          }
          if (attempt < maxAttempts && !budgetExhausted()) {
            emitLog(`agent ${label} attempt ${attempt}/${maxAttempts} failed: ${lastMessage}; retrying`);
            await abortableDelay(delay, runSignal);
          }
          attempt++;
          restarting = false;
          continue;
        }

        // Success. Token accounting is deterministic bookkeeping and runs here. The journal write and the
        // onProgress callback are moved OUT of the retryable region and made best-effort — a disk-full put
        // or a throwing onProgress must never re-run (and re-spend) an already-paid-for model turn.
        spend(outputTokens ?? estimateTokens(result));
        try {
          await options.journal?.put(
            journalEntryFromCall(call, result, {
              ...(sessionId ? { sessionId } : {}),
              ...(backend ? { backend } : {}),
            }),
          );
        } catch (putError) {
          emitLog(`agent ${label} journal write failed (result not cached): ${errorMessage(putError)}`);
        }
        try {
          options.onProgress?.(
            agentProgress(label, assignedPhase, "completed", {
              ...routing,
              result,
              index,
              key: cacheKey,
              ...(backend ? { backend } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(usage ? { usage } : {}),
            }),
          );
        } catch (progressError) {
          emitLog(`agent ${label} onProgress(completed) threw (ignored): ${errorMessage(progressError)}`);
        }
        outcome = "completed";
        return result;
      }

      // Retries exhausted: record the failure and return null so `.filter(Boolean)` works (Claude parity).
      emitLog(`agent ${label} failed after ${attempts} attempt(s): ${lastMessage}`);
      state.failures.push({
        label,
        ...(assignedPhase !== undefined ? { phase: assignedPhase } : {}),
        index,
        key: cacheKey,
        attempts,
        error: lastMessage,
      });
      options.onProgress?.(agentProgress(label, assignedPhase, "failed", { error: lastMessage, index, key: cacheKey, ...routing }));
      return null;
    };
    if (!hooks) return limiter(dispatch);
    // Keep hook processes within the same concurrency bound as agent turns.
    const settled = limiter(() => dispatch().finally(async () => {
      if (!dispatched) return;
      const status = runSignal.aborted ? "cancelled" : outcome;
      await hooks.emit(status === "failed" || status === "cancelled" ? "AgentError" : "AgentStop",
        { ...dispatched, status });
    }));
    inFlight.add(settled);
    try {
      return await settled;
    } finally {
      inFlight.delete(settled);
    }
  };

  /** Opens one shared session per runner, context and effort. Falls back to a normal call when it cannot. */
  const primeSession = async (
    runner: WorkflowAgentRunner, call: WorkflowAgentCall, signal: AbortSignal,
  ): Promise<string | undefined> => {
    if (!runner.prime) {
      warnOnce("fork is not supported by this backend; sending the shared context with each call instead");
      return undefined;
    }
    const sessions = primed.get(runner) ?? new Map<string, Promise<string>>();
    primed.set(runner, sessions);
    const key = JSON.stringify([(call.options.context as ContextRef).hash, call.options.model, call.options.effort, call.options.access]);
    let session = sessions.get(key);
    if (!session) {
      // Shared by several calls, so its cost belongs to the run and it outlives the call that asked first.
      const opened = runner.prime(call, agentSignal, ({ usage, outputTokens, warning }) => {
        recordUsage(usage);
        spend(outputTokens ?? 0);
        if (warning) warnOnce(warning);
      });
      session = opened;
      sessions.set(key, opened);
      inFlight.add(opened);
      opened.catch(() => { if (sessions.get(key) === opened) sessions.delete(key); }).finally(() => inFlight.delete(opened));
    }
    try {
      return await untilAborted(session, signal);
    } catch (error) {
      if (signal.aborted || providerLimit(error)) throw error;
      warnOnce(`could not open a session to fork (${errorMessage(error)}); sending the shared context instead`);
      return undefined;
    }
  };

  ctx.runService = async (type, payload, scope) => {
    throwIfAborted();
    if (type === "context") return packs.build(payload.value, scope);
    if (type === "handoff") return writeHandoff(options.reportDir, runId, payload.value, payload.options);
    if (type === "board") {
      if (!options.board) throw new WorkflowInputError("board is not available in this run");
      return options.board(requireString(payload.action, "board action"), payload.value);
    }
    throw new WorkflowInputError(`Unknown workflow request: ${type}`);
  };

  ctx.runNestedWorkflow = (nameOrRef: unknown, args: unknown, callerDepth: number) => {
    // Register the nested run in `inFlight` SYNCHRONOUSLY (before any await), so a fire-and-forget
    // `workflow()` still running when the root settles is awaited (and its child killed) in the
    // runWorkflow finally instead of being orphaned. The nested child inherits ctx.agentSignal, so
    // internalAbort.abort() in that finally tears it down.
    const promise = (async () => {
      throwIfAborted();
      if (callerDepth >= 1) {
        throw new WorkflowInputError("workflow() nesting is one level only");
      }
      if (!options.resolveWorkflow) {
        throw new WorkflowInputError(
          "workflow() requires a resolver/registry, but none was configured for this run.",
        );
      }
      const ref = toWorkflowRef(nameOrRef);
      const resolved = await options.resolveWorkflow(ref);
      const parsed = parseWorkflowScript(resolved.script);
      if (options.strict) assertStrictScript(resolved.script);
      return executeWorkflow(parsed.body, parsed.meta, ctx, args, callerDepth + 1, resolved.name);
    })();
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise)).catch(() => undefined);
    return promise;
  };

  return ctx;
}

/**
 * Generates the Bun runner source for one script and executes it in a child process. The child
 * routes `agent()`, `workflow()`, `phase()`, and `log()` back to the shared {@link RunContext}.
 */
async function executeWorkflow(
  body: string,
  meta: WorkflowMeta,
  ctx: RunContext,
  args: unknown,
  depth: number,
  phasePrefix: string | undefined,
): Promise<unknown> {
  // Ends agents this script left running, so a failed nested workflow cannot keep spending.
  const scope = new AbortController();
  const signal = AbortSignal.any([ctx.agentSignal, scope.signal]);
  const agents = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    if (depth > 0) {
      agents.add(work);
      work.catch(() => undefined).finally(() => agents.delete(work));
    }
    return work;
  };
  const nested = depth > 0 ? signal : undefined;
  const runAgent = (prompt: unknown, options?: unknown) => track(ctx.runAgent(prompt, options, nested));
  const runService: RunContext["runService"] = (type, payload) => track(ctx.runService(type, payload, nested));
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-workflow-bun-"));
  try {
    const name = meta.name;
    const safeName = (name || "workflow").replace(/[^A-Za-z0-9_.-]/g, "_") || "workflow";
    const runnerPath = path.join(tempDir, `${safeName}.runner.ts`);
    await writeFile(
      runnerPath,
      bunRunnerSource(body, ctx.tokenBudget, args, ctx.cwd, depth, phasePrefix, phaseModelMap(meta), ctx.options.strict === true),
      "utf8",
    );
    const childOptions: BunChildOptions = {
      bunPath: ctx.bunPath,
      cwd: ctx.cwd,
      // The combined internal+user signal: user cancel OR internal cleanup (root settled) both tear the
      // child down. This is what stops a leaked/nested Bun child from re-arming its idle watchdog forever.
      signal: ctx.agentSignal,
      idleTimeoutMs: resolveWorkflowIdleTimeout(ctx.options.workflowIdleTimeoutMs),
      emitLog: ctx.emitLog,
      recordPhase: ctx.recordPhase,
      runAgent,
      runNestedWorkflow: ctx.runNestedWorkflow,
      runService,
      spent: () => ctx.state.spent,
    };
    return await runBunChild(runnerPath, childOptions);
  } finally {
    if (agents.size) ctx.emitLog(`workflow ${meta.name} ended with ${agents.size} agent(s) still running; cancelling them.`);
    scope.abort();
    await Promise.allSettled([...agents]);
    await rm(tempDir, { recursive: true, force: true });
  }
}

function bunRunnerSource(
  body: string,
  tokenBudget: number | null | undefined,
  args: unknown,
  cwd: string,
  depth: number,
  phasePrefix: string | undefined,
  phaseModels: Record<string, string>,
  strict: boolean,
): string {
  return `const IPC_PREFIX = ${JSON.stringify(IPC_PREFIX)};
let nextRequestId = 1;
const pendingRequests = new Map();
let stdinFragments = [];
let sharedSpent = Number(process.env[${JSON.stringify(INITIAL_SPENT_ENV)}]);
const tokenBudget = ${tokenBudget === undefined ? "null" : JSON.stringify(tokenBudget)};
const args = ${args === undefined ? "undefined" : JSON.stringify(args)};
const cwd = ${JSON.stringify(cwd)};
const __depth = ${JSON.stringify(depth)};
const __phasePrefix = ${phasePrefix === undefined ? "undefined" : JSON.stringify(phasePrefix)};
const __phaseModels = ${JSON.stringify(phaseModels)};
let currentPhase = __phasePrefix;
let currentPhaseModel = undefined;

function send(message) {
  process.stdout.write(IPC_PREFIX + JSON.stringify(message) + "\\n");
}

function finish(message) {
  // Write the final line honoring backpressure: process.exit() does NOT drain pending pipe writes, so a
  // multi-MB result line could be truncated (parent then reports "exited without producing a result").
  // Exit only once the write callback fires (the data has been handed to the OS).
  process.stdout.write(IPC_PREFIX + JSON.stringify(message) + "\\n", () => process.exit(0));
}

function emitLog(message) {
  send({ kind: "event", type: "log", payload: { message: String(message) } });
}

function request(type, payload) {
  const id = nextRequestId++;
  send({ kind: "request", id, type, payload });
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
  });
}

function trackWorkflowPromise(promise) {
  // Swallow rejections on a DERIVED promise so a fire-and-forget agent()/workflow() that rejects does not
  // crash the child with an unhandledRejection. The original promise still rejects for any awaiter.
  promise.catch(() => undefined);
  return promise;
}

function makeChildError(errorInfo) {
  const error = new Error(errorInfo && errorInfo.message ? errorInfo.message : String(errorInfo));
  // Fatal (cap/budget/abort/provider-resolution) errors must survive the IPC boundary as a structured
  // flag — the error TYPE is flattened to a message across IPC, so parallel()/pipeline() key off this
  // field (not instanceof) to decide whether to rethrow (hard-fail) or swallow into null.
  if (errorInfo && errorInfo.fatal) error.__workflowFatal = true;
  return error;
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  let start = 0;
  let index;
  while ((index = chunk.indexOf("\\n", start)) >= 0) {
    const fragment = chunk.slice(start, index);
    start = index + 1;
    let line = fragment;
    if (stdinFragments.length > 0) {
      stdinFragments.push(fragment);
      line = stdinFragments.join("");
      stdinFragments = [];
    }
    if (!line.startsWith(IPC_PREFIX)) continue;
    const message = JSON.parse(line.slice(IPC_PREFIX.length));
    if (message.kind !== "response") continue;
    if (typeof message.spent === "number") sharedSpent = message.spent;
    const pending = pendingRequests.get(message.id);
    if (!pending) continue;
    pendingRequests.delete(message.id);
    if (message.error) pending.reject(makeChildError(message.error));
    else pending.resolve(message.value);
  }
  if (start < chunk.length) stdinFragments.push(chunk.slice(start));
});

console.log = (...values) => emitLog(values.join(" "));
console.info = console.log;
console.warn = (...values) => emitLog("[warn] " + values.join(" "));
console.error = (...values) => emitLog("[error] " + values.join(" "));

function phase(title) {
  const text = String(title);
  currentPhase = __phasePrefix ? __phasePrefix + " \\u00b7 " + text : text;
  currentPhaseModel = __phaseModels[text];
  send({ kind: "event", type: "phase", payload: { title: currentPhase } });
}

function log(message) {
  emitLog(message);
}

function agent(prompt, options = {}) {
  const opts = options && typeof options === "object" ? { ...options } : options;
  if (opts && typeof opts === "object" && opts.phase === undefined && currentPhase !== undefined) {
    opts.phase = currentPhase;
  }
  if (opts && typeof opts === "object" && opts.model === undefined) {
    const phaseModel = typeof opts.phase === "string" ? modelForPhase(opts.phase) : currentPhaseModel;
    if (phaseModel !== undefined) opts.model = phaseModel;
  }
  return trackWorkflowPromise(request("agent", { prompt, options: opts }));
}

function modelForPhase(phaseTitle) {
  if (Object.prototype.hasOwnProperty.call(__phaseModels, phaseTitle)) return __phaseModels[phaseTitle];
  if (__phasePrefix && typeof phaseTitle === "string") {
    const prefix = __phasePrefix + " \\u00b7 ";
    if (phaseTitle.startsWith(prefix)) return __phaseModels[phaseTitle.slice(prefix.length)];
  }
  return undefined;
}

function workflow(nameOrRef, workflowArgs) {
  if (__depth > 0) {
    throw new Error("workflow() nesting is one level only");
  }
  return trackWorkflowPromise(request("workflow", { nameOrRef, args: workflowArgs, depth: __depth }));
}

async function parallel(thunks) {
  if (!Array.isArray(thunks)) throw new TypeError("parallel() expects an array of functions");
  if (thunks.length > ${MAX_ITEMS_PER_CALL}) {
    throw new Error("parallel() accepts at most ${MAX_ITEMS_PER_CALL} items; received " + thunks.length);
  }
  if (thunks.some((thunk) => typeof thunk !== "function")) {
    throw new TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
  }
  return Promise.all(
    thunks.map(async (thunk, index) => {
      try {
        return await thunk();
      } catch (error) {
        if (error && error.__workflowFatal) throw error;
        emitLog("parallel[" + index + "] failed: " + errorMessage(error));
        return null;
      }
    }),
  );
}

async function pipeline(items, ...stages) {
  if (!Array.isArray(items)) throw new TypeError("pipeline() expects an array as the first argument");
  if (items.length > ${MAX_ITEMS_PER_CALL}) {
    throw new Error("pipeline() accepts at most ${MAX_ITEMS_PER_CALL} items; received " + items.length);
  }
  if (stages.some((stage) => typeof stage !== "function")) {
    throw new TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)");
  }
  return Promise.all(
    items.map(async (item, index) => {
      let value = item;
      for (const stage of stages) {
        try {
          value = await stage(value, item, index);
        } catch (error) {
          if (error && error.__workflowFatal) throw error;
          emitLog("pipeline[" + index + "] failed: " + errorMessage(error));
          return null;
        }
      }
      return value;
    }),
  );
}

const context = (spec) => trackWorkflowPromise(request("context", { value: spec }));
const handoff = (report, options) => trackWorkflowPromise(request("handoff", { value: report, options }));
const boardCall = (action) => (value) => trackWorkflowPromise(request("board", { action, value }));
const board = Object.freeze({
  record: boardCall("record"), find: boardCall("find"),
  addTask: boardCall("addTask"), tasks: boardCall("tasks"), claim: boardCall("claim"),
  renew: boardCall("renew"), release: boardCall("release"), complete: boardCall("complete"),
});
${PATTERNS_SOURCE}
const budget = Object.freeze({
  total: tokenBudget,
  spent: () => sharedSpent,
  remaining: () => tokenBudget == null ? Infinity : Math.max(0, tokenBudget - sharedSpent),
});

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function assertNoWorkflowPromises(value, seen = new Set()) {
  if (value === null || typeof value !== "object") return;
  if (typeof value.then === "function") {
    throw new Error("workflow result must be serializable; did you forget to await agent(), parallel(), pipeline(), or workflow()?");
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoWorkflowPromises(item, seen);
    return;
  }
  for (const item of Object.values(value)) assertNoWorkflowPromises(item, seen);
}

${strict ? STRICT_GLOBALS_SOURCE : ""}
async function __workflow_main(${strict ? "Date, Math" : ""}) {
${body}
}

try {
  const result = await __workflow_main(${strict ? "__StrictDate, __strictMath" : ""});
  assertNoWorkflowPromises(result);
  finish({ kind: "result", value: result });
} catch (error) {
  finish({
    kind: "error",
    error: {
      message: errorMessage(error),
      stack: error instanceof Error ? error.stack : undefined,
      fatal: Boolean(error && error.__workflowFatal),
    },
  });
}
`;
}

async function runBunChild(runnerPath: string, options: BunChildOptions): Promise<unknown> {
  // Bun would otherwise load bunfig.toml preloads and .env from the project, which agents and cloned
  // repositories control, and run them on the host before the workflow starts.
  const config = path.join(path.dirname(runnerPath), "bunfig.toml");
  await writeFile(config, "");
  const child = spawn(options.bunPath, [`--config=${config}`, "--no-env-file", runnerPath], {
    cwd: options.cwd,
    // Read the shared spend at spawn time, after the runner file has been written.
    env: { ...process.env, [INITIAL_SPENT_ENV]: String(options.spent()) },
    stdio: "pipe",
  });
  // Decode incrementally so multibyte characters can span pipe chunks.
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutFragments: string[] = [];
    let stdoutLineLength = 0;
    let stderrBuffer = "";
    let pendingChildRequests = 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };

    const armIdleTimer = () => {
      clearIdleTimer();
      if (settled || options.idleTimeoutMs === null || pendingChildRequests > 0) return;
      idleTimer = setTimeout(() => {
        settle(
          new WorkflowInputError(
            `Bun workflow made no progress for ${options.idleTimeoutMs}ms while not waiting on an agent/workflow request. ` +
              "Check for an infinite loop or pass workflowIdleTimeoutMs: null to disable the watchdog.",
          ),
        );
      }, options.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const requestHooks: BunChildRequestHooks = {
      requestStarted: () => {
        pendingChildRequests++;
        clearIdleTimer();
      },
      requestSettled: () => {
        pendingChildRequests = Math.max(0, pendingChildRequests - 1);
        armIdleTimer();
      },
    };

    const settle = (error: unknown, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      clearIdleTimer();
      options.signal?.removeEventListener("abort", abort);
      // Whenever we settle with an error while the child is still alive (malformed IPC, stdin write
      // failure, idle watchdog, abort, oversized buffer), kill it — otherwise it is orphaned and keeps
      // re-arming its own idle watchdog forever. Guarded so an already-exited child is not re-signalled.
      if (error && !child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      if (error) reject(error);
      else resolve(value);
    };

    const abort = () => {
      settle(new WorkflowAbortError());
    };

    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener("abort", abort, { once: true });

    armIdleTimer();

    child.on("error", (error) => settle(normalizeBunSpawnError(error, options.bunPath)));
    child.stdin.on("error", (error) => {
      if (isClosedPipeError(error)) return;
      settle(error);
    });
    // The child can exit while the terminal result is still queued in its stdout pipe.
    child.once("exit", () => {
      if (settled) return;
      // Descendants can hold the pipes open after Bun has already exited.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(new WorkflowInputError(stderrBuffer.trim() || "Bun exited without closing its output streams"));
      }, 5000);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settle(new WorkflowInputError("Bun workflow exited without producing a result"));
        return;
      }
      const detail = stderrBuffer.trim() || `exit code ${code ?? "unknown"}${signal ? `, signal ${signal}` : ""}`;
      settle(new WorkflowInputError(`Bun workflow failed: ${detail}`));
    });

    child.stdout.on("data", (chunk: string) => {
      armIdleTimer();
      if (settled) return;
      // Scan each chunk once; concatenating every chunk with the incomplete line repeatedly copies it.
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const end = newline === -1 ? chunk.length : newline;
        const fragment = chunk.slice(start, end);
        if (newline === -1) {
          stdoutLineLength += fragment.length;
          if (stdoutLineLength > MAX_CHILD_STDOUT_LINE_CHARS) {
            settle(new WorkflowInputError(
              `Bun workflow emitted over ${MAX_CHILD_STDOUT_LINE_CHARS} characters on one line without a newline; aborting to avoid unbounded memory growth.`,
            ));
          } else {
            stdoutFragments.push(fragment);
          }
          return;
        }
        let line = fragment;
        if (stdoutFragments.length > 0) {
          stdoutFragments.push(fragment);
          line = stdoutFragments.join("");
          stdoutFragments = [];
        }
        stdoutLineLength = 0;
        handleChildStdoutLine(child, line, options, settle, requestHooks);
        if (settled) return;
        start = newline + 1;
      }
    });

    child.stderr.on("data", (text: string) => {
      armIdleTimer();
      // Keep only a bounded tail for the failure message; chatty stderr must not grow without limit.
      stderrBuffer = (stderrBuffer + text).slice(-MAX_CHILD_STDERR_TAIL_BYTES);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) options.emitLog(`[stderr] ${line}`);
      }
    });
  });
}

function handleChildStdoutLine(
  child: ChildProcessWithoutNullStreams,
  line: string,
  options: BunChildOptions,
  settle: (error: unknown, value?: unknown) => void,
  requestHooks: BunChildRequestHooks,
): void {
  if (!line.startsWith(IPC_PREFIX)) {
    if (line.trim()) options.emitLog(line);
    return;
  }

  let message: ChildMessage;
  try {
    message = JSON.parse(line.slice(IPC_PREFIX.length)) as ChildMessage;
  } catch (error) {
    settle(new WorkflowInputError(`Invalid Bun workflow IPC message: ${errorMessage(error)}`));
    return;
  }

  if (message.kind === "event") {
    if (message.type === "phase") options.recordPhase(message.payload.title);
    else if (message.type === "log") options.emitLog(message.payload.message);
    return;
  }

  if (message.kind === "request") {
    if (message.type === "agent") {
      requestHooks.requestStarted();
      options
        .runAgent(message.payload.prompt, message.payload.options)
        .then((value) => sendChildResponse(child, message.id, value, undefined, options.spent()))
        // Any runAgent rejection is a hard-fail (cap/budget/abort/provider-resolution): ordinary agent
        // failures resolve to null. Tag it `fatal` so parallel()/pipeline() rethrow instead of null-ing it.
        .catch((error) => sendChildResponse(child, message.id, undefined, error, options.spent(), true))
        .finally(requestHooks.requestSettled);
      return;
    }
    if (message.type === "workflow") {
      const callerDepth = typeof message.payload.depth === "number" ? message.payload.depth : 0;
      requestHooks.requestStarted();
      options
        .runNestedWorkflow(message.payload.nameOrRef, message.payload.args, callerDepth)
        .then((value) => sendChildResponse(child, message.id, value, undefined, options.spent()))
        // Only a cap, budget, abort or routing failure stops the parent. Anything else is an ordinary
        // error: catchable, and null inside parallel() or pipeline().
        .catch((error) => sendChildResponse(child, message.id, undefined, error, options.spent(), isFatalError(error)))
        .finally(requestHooks.requestSettled);
      return;
    }
    if (message.type === "context" || message.type === "handoff" || message.type === "board") {
      requestHooks.requestStarted();
      options
        .runService(message.type, message.payload)
        .then((value) => sendChildResponse(child, message.id, value, undefined, options.spent()))
        .catch((error) => sendChildResponse(child, message.id, undefined, error, options.spent(), isFatalError(error)))
        .finally(requestHooks.requestSettled);
      return;
    }
    sendChildResponse(child, message.id, undefined, new WorkflowInputError(`Unknown workflow request: ${message.type}`), options.spent(), true);
    return;
  }

  if (message.kind === "result") {
    settle(undefined, message.value);
    return;
  }

  if (message.kind === "error") {
    const error = new WorkflowInputError(message.error.message);
    if (message.error.stack) error.stack = message.error.stack;
    if (message.error.fatal) fatalErrors.add(error);
    settle(error);
  }
}

function sendChildResponse(
  child: ChildProcessWithoutNullStreams,
  id: number,
  value: unknown,
  error?: unknown,
  spent?: number,
  fatal?: boolean,
): void {
  const message = error
    ? { kind: "response", id, error: { message: errorMessage(error), ...(fatal ? { fatal: true } : {}) }, spent }
    : { kind: "response", id, value, spent };
  // The child may have already exited (e.g. fire-and-forget agent() left in flight); guard the write.
  if (child.killed || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) return;
  try {
    child.stdin.write(`${IPC_PREFIX}${JSON.stringify(message)}\n`, (writeError) => {
      if (writeError && !isClosedPipeError(writeError)) child.emit("error", writeError);
    });
  } catch {
    // Child gone; nothing to deliver to.
  }
}

/** Errors that already hard-failed inside a nested workflow. */
const fatalErrors = new WeakSet<object>();

function isFatalError(error: unknown): boolean {
  return error instanceof WorkflowAbortError || error instanceof WorkflowAgentCapError ||
    error instanceof WorkflowBudgetExceededError || (error instanceof Error && fatalErrors.has(error));
}

/** Lets callers prepare at the same time but start strictly in the order they arrived. */
function createTurnstile(): InOrder {
  let last: Promise<void> = Promise.resolve();
  let waiting = 0;
  return async (prepare, start) => {
    if (!prepare && waiting === 0) return start(undefined as never);
    const previous = last;
    let release!: () => void;
    last = new Promise((resolve) => { release = resolve; });
    waiting++;
    try {
      const prepared = prepare?.();
      // Observed below. Waiting for the turn first must not leave a rejection unhandled.
      prepared?.catch(() => {});
      await previous;
      // Not awaited: the next caller may start as soon as this one has.
      return start(await prepared as never);
    } finally {
      waiting--;
      release();
    }
  };
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new WorkflowAbortError());
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

interface WarmUpTurn { ready: () => void }

/**
 * Lets one call per runner and context go first. The rest wait until it begins responding, because a
 * prompt prefix can only be read from cache after the first request has written it.
 */
function createWarmUp() {
  const groups = new WeakMap<WorkflowAgentRunner, Map<string, Promise<void>>>();
  return {
    async enter(runner: WorkflowAgentRunner, key: string, signal: AbortSignal): Promise<WarmUpTurn> {
      const gates = groups.get(runner) ?? new Map<string, Promise<void>>();
      groups.set(runner, gates);
      const gate = gates.get(key);
      if (!gate) {
        let ready!: () => void;
        gates.set(key, new Promise<void>((resolve) => { ready = resolve; }));
        return { ready };
      }
      const limit = new AbortController();
      await Promise.race([gate, abortableDelay(WARM_UP_LIMIT_MS, AbortSignal.any([signal, limit.signal]))]);
      limit.abort();
      return { ready: () => {} };
    },
  };
}

/** Keeps short reports whole. Stores a long one in a file and returns its opening plus the path. */
async function writeHandoff(dir: string | undefined, runId: string, value: unknown, rawOptions: unknown): Promise<unknown> {
  const limit = (rawOptions as { limit?: unknown } | undefined)?.limit ?? DEFAULT_HANDOFF_CHARS;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1) throw new WorkflowInputError("handoff limit must be a positive integer");
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!dir || text.length <= (limit as number)) return text;
  const name = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const file = path.join(dir, runId.replace(/[^A-Za-z0-9_.-]/g, "_"), `${name}.md`);
  await atomicWriteFile(file, text);
  return `${text.slice(0, limit as number)}\n[Shortened from ${text.length} characters. Full report: ${file}]`;
}

function isClosedPipeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END";
}

function normalizeAgentOptions(value: unknown): WorkflowAgentOptions {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object") throw new TypeError("agent options must be an object");
  const options = value as WorkflowAgentOptions;
  const normalized: WorkflowAgentOptions = { ...options };
  setOptionalString(normalized, "label", options.label, "agent label");
  setOptionalString(normalized, "phase", options.phase, "agent phase");
  setOptionalString(normalized, "model", options.model, "agent model");
  setOptionalString(normalized, "provider", options.provider, "agent provider");
  setOptionalString(normalized, "isolation", options.isolation, "agent isolation");
  setOptionalString(normalized, "agentType", options.agentType, "agent type");
  setOptionalString(normalized, "effort", options.effort, "agent effort");
  if (normalized.effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(normalized.effort)) {
    throw new WorkflowInputError(`agent effort must be one of ${EFFORT_LEVELS.join(", ")}, got "${normalized.effort}"`);
  }
  if (options.access !== undefined) assertAccess(options.access);
  if (options.fork !== undefined && typeof options.fork !== "boolean") throw new WorkflowInputError("agent fork must be true or false");
  return normalized;
}

/** A misspelled limit would otherwise be ignored and leave the agent with full access. */
function assertAccess(access: AgentAccess): void {
  if (!access || typeof access !== "object" || Array.isArray(access)) {
    throw new WorkflowInputError("agent access must be an object such as { sandbox: 'read-only' }");
  }
  const { sandbox, network, webSearch, mcp, ...unknown } = access;
  if (Object.keys(unknown).length) throw new WorkflowInputError(`unknown agent access setting: ${Object.keys(unknown).join(", ")}`);
  if (sandbox !== undefined && !["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new WorkflowInputError("access.sandbox must be read-only, workspace-write or danger-full-access");
  }
  for (const [name, value] of Object.entries({ network, webSearch })) {
    if (value !== undefined && typeof value !== "boolean") throw new WorkflowInputError(`access.${name} must be true or false`);
  }
  if (mcp !== undefined && typeof mcp !== "boolean" && !(Array.isArray(mcp) && mcp.every((name) => typeof name === "string"))) {
    throw new WorkflowInputError("access.mcp must be true, false or a list of server names");
  }
}

function normalizeAgentResult(result: unknown, schema: JsonSchema | undefined): unknown {
  if (!schema) return result;
  if (result === null) return null;
  const value = typeof result === "string" ? parseJsonResult(result) : result;
  const normalized = stripNullOptionalFields(value, schema);
  const validate = compileAgentSchema(schema);
  if (!validate(normalized)) {
    throw new WorkflowInputError(`StructuredOutput validation failure: ${describeSchemaErrors(validate.errors)}`);
  }
  return normalized;
}

function stripNullOptionalFields(value: unknown, schema: JsonSchema): unknown {
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    const itemSchema = !Array.isArray(schema.items) ? schema.items : undefined;
    if (!itemSchema) return value;
    let changed = false;
    const next = value.map((item) => {
      const stripped = stripNullOptionalFields(item, itemSchema);
      if (stripped !== item) changed = true;
      return stripped;
    });
    return changed ? next : value;
  }

  if (typeof value !== "object") return value;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") return value;

  const input = value as Record<string, unknown>;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let output: Record<string, unknown> | undefined;

  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!(key in input)) continue;
    const propertyValue = input[key];
    if (propertyValue === null && !required.has(key)) {
      output ??= { ...input };
      delete output[key];
      continue;
    }
    const stripped = stripNullOptionalFields(propertyValue, propertySchema);
    if (stripped !== propertyValue) {
      output ??= { ...input };
      output[key] = stripped;
    }
  }

  return output ?? value;
}

function parseJsonResult(text: string): unknown {
  try {
    return JSON.parse(stripJsonFences(text));
  } catch {
    throw new WorkflowInputError("agent({schema}) completed without JSON structured output");
  }
}

/** Strips a leading/trailing Markdown code fence (```json ... ```), tolerating chatty models. */
function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const withoutOpen = trimmed.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, "");
  return withoutOpen.replace(/\n?```\s*$/, "").trim();
}

function resolveConcurrency(requested: number | undefined): number {
  if (requested !== undefined && !Number.isNaN(requested)) {
    return Math.max(1, Math.min(Math.trunc(requested), MAX_REQUESTED_CONCURRENCY));
  }
  const cpuCount = os.cpus()?.length || 4;
  return Math.max(1, Math.min(16, cpuCount - 2));
}

function resolveWorkflowIdleTimeout(requested: number | null | undefined): number | null {
  if (requested === null) return null;
  if (requested === undefined) return DEFAULT_WORKFLOW_IDLE_TIMEOUT_MS;
  if (requested <= 0) return null;
  return requested;
}

function normalizeBunSpawnError(error: Error, bunPath: string): Error {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") {
    return new WorkflowInputError(
      `Bun runtime not found at "${bunPath}". Install Bun, add it to PATH, or pass --bun <path> / bunPath in the library API.`,
    );
  }
  return error;
}

function phaseModelMap(meta: WorkflowMeta): Record<string, string> {
  const models: Record<string, string> = {};
  for (const phase of meta.phases ?? []) {
    if (phase.model !== undefined) models[phase.title] = phase.model;
  }
  return models;
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

function toWorkflowRef(value: unknown): WorkflowRef {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { scriptPath?: unknown }).scriptPath === "string") {
    return { scriptPath: (value as { scriptPath: string }).scriptPath };
  }
  throw new WorkflowInputError('workflow() expects a name string or { scriptPath: "..." }');
}

function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
}

function setOptionalString<T extends WorkflowAgentOptions, K extends keyof T>(
  target: T,
  key: K,
  value: unknown,
  name: string,
): void {
  if (value === undefined) delete target[key];
  else target[key] = requireString(value, name) as T[K];
}

function withAgentIdentity(
  options: WorkflowAgentOptions,
  label: string,
  phase: string | undefined,
): WorkflowAgentOptions {
  return {
    ...options,
    label,
    ...(phase !== undefined ? { phase } : {}),
  };
}

function omitKey<T extends object, K extends keyof T>(source: T, key: K): T {
  const copy = { ...source };
  delete copy[key];
  return copy;
}

function agentProgress(
  label: string,
  phase: string | undefined,
  state: "started" | "completed" | "cached" | "failed" | "skipped",
  extra: Record<string, unknown> = {},
) {
  return {
    type: "agent" as const,
    label,
    state,
    ...(phase !== undefined ? { phase } : {}),
    ...extra,
  };
}

function defaultAgentLabel(phase: string | undefined, index: number): string {
  return phase ? `${phase} agent ${index}` : `agent ${index}`;
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

/** Exponential backoff between agent retries, capped at 5s. */
function retryBackoffMs(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), 5000);
}

/** Resolves after `ms`, or early if `signal` aborts (the loop re-checks abort on the next pass). */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function remainingBudget(tokenBudget: number, state: RuntimeState): number {
  return Math.max(0, tokenBudget - state.spent);
}

function cryptoRandomId(): string {
  return randomUUID().slice(0, 12);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
