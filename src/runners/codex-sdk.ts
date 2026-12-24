import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Codex, type CodexOptions, type SandboxMode, type Thread, type ThreadOptions } from "@openai/codex-sdk";
import type { AgentUsage, UsagePricing, WorkflowAgentCall, WorkflowAgentMeta, WorkflowAgentRunner } from "../types.js";
import { priceUsage } from "../usage.js";
import { configuredMcpServers, disabledMcpServers, narrowSandbox } from "./access.js";
import { runCodexFork, type CodexTurn, type CodexUsage } from "./codex-fork.js";
import { buildSubagentPrompt, repairPrompt, sharedPromptParts } from "./prompt.js";
import { agentTimeoutError, DEFAULT_AGENT_TIMEOUT_MS, startAgentTimeout, type AgentTimeout } from "./turn-control.js";
import { createDetachedWorktree } from "./worktree.js";

type OnMeta = (meta: WorkflowAgentMeta) => void;
type TurnOptions = NonNullable<Parameters<Thread["run"]>[1]>;

const SESSION_CHECK_MS = 400;

export interface CodexSdkAgentRunnerOptions {
  codex?: Codex;
  codexOptions?: CodexOptions;
  cwd?: string;
  model?: string;
  sandboxMode?: SandboxMode;
  skipGitRepoCheck?: boolean;
  approvalPolicy?: ThreadOptions["approvalPolicy"];
  networkAccessEnabled?: boolean;
  webSearchMode?: ThreadOptions["webSearchMode"];
  webSearchEnabled?: boolean;
  modelReasoningEffort?: ThreadOptions["modelReasoningEffort"];
  additionalDirectories?: string[];
  baseInstructions?: string;
  /** Per-agent total-duration timeout in ms. Defaults to 15 min; set 0 to disable. */
  agentTimeoutMs?: number;
  /** MCP servers this provider may use. `false` allows none. Defaults to all configured servers. */
  mcp?: boolean | string[];
  pricing?: UsagePricing;
  /** Codex executable used for forking, which the SDK does not support. */
  command?: string;
  /** Overrides server discovery in tests. */
  mcpServers?: string[];
}

/**
 * Runs each workflow `agent()` call as an independent Codex thread via `@openai/codex-sdk`.
 * Honors the Claude-style agent options: `schema` (StructuredOutput), `label`/`phase` (prompt
 * context), `agentType` as a role directive in the prompt, and `isolation: 'worktree'` (a fresh detached git
 * worktree). In-script `model` values are intentionally ignored; select the Codex model at the
 * runner/CLI layer instead so Claude workflows with hard-coded model names remain portable.
 */
export class CodexSdkAgentRunner implements WorkflowAgentRunner {
  private readonly clients = new Map<string, Codex>();
  private servers: Promise<string[]> | undefined;

  constructor(private readonly options: CodexSdkAgentRunnerOptions = {}) {}

  async run(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: OnMeta): Promise<unknown> {
    onMeta?.({ backend: "codex" });
    const baseCwd = this.options.cwd ?? process.cwd();
    const worktree = call.options.isolation === "worktree" ? await createDetachedWorktree(baseCwd) : undefined;
    try {
      const threadOptions = this.threadOptions(call, worktree?.dir ?? baseCwd);
      const prompt = buildPrompt(call, this.options.baseInstructions, Boolean(worktree));
      const turn = await this.withTimeout(signal, async (timeout) => {
        const { client, disabled } = await this.client(call);
        return call.forkFrom
          ? this.fork(call, call.forkFrom, prompt, threadOptions, disabled, timeout, onMeta)
          : runTurn(client.startThread(threadOptions), prompt, turnOptions(call, timeout), onMeta);
      });
      this.report(turn, onMeta);
      return turn.finalResponse;
    } finally {
      if (worktree) await worktree.cleanup(onMeta);
    }
  }

  /** Continues the session read-only, because only the format of an existing answer needs to change. */
  async repair(call: WorkflowAgentCall, sessionId: string, problem: string, signal?: AbortSignal, onMeta?: OnMeta): Promise<unknown> {
    const threadOptions: ThreadOptions = { ...this.threadOptions(call, this.options.cwd ?? process.cwd()), sandboxMode: "read-only" };
    const turn = await this.withTimeout(signal, async (timeout) => {
      const { client } = await this.client(call);
      return runTurn(client.resumeThread(sessionId, threadOptions), repairPrompt(problem), turnOptions(call, timeout), undefined);
    });
    this.report(turn, onMeta);
    return turn.finalResponse;
  }

  async prime(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: OnMeta): Promise<string> {
    const threadOptions = this.threadOptions(call, this.options.cwd ?? process.cwd());
    const prompt = [...sharedPromptParts(call, this.options.baseInstructions),
      "Your task arrives in the next message. Do not use tools now. Reply with only the word READY."].filter(Boolean).join("\n\n");
    let sessionId: string | undefined;
    const turn = await this.withTimeout(signal, async (timeout) => {
      const { client } = await this.client(call);
      return runTurn(client.startThread(threadOptions), prompt, timeout.signal ? { signal: timeout.signal } : {}, (meta) => {
        if (meta.sessionId) sessionId = meta.sessionId;
      });
    });
    this.report(turn, onMeta);
    if (!sessionId) throw new Error("Codex did not report a session id");
    return sessionId;
  }

  private async fork(
    call: WorkflowAgentCall, sessionId: string, prompt: string, options: ThreadOptions, disabledMcp: string[],
    timeout: AgentTimeout, onMeta: OnMeta | undefined,
  ): Promise<CodexTurn> {
    const schemaDir = call.options.schema ? await mkdtemp(path.join(os.tmpdir(), "codex-workflow-schema-")) : undefined;
    try {
      const schemaFile = schemaDir ? path.join(schemaDir, "schema.json") : undefined;
      if (schemaFile) await writeFile(schemaFile, JSON.stringify(toStrictJsonSchema(call.options.schema)));
      return await runCodexFork({
        command: this.options.command ?? process.env.CODEX_WORKFLOW_CODEX_COMMAND ?? "codex",
        sessionId, prompt, options, disabledMcp,
        ...(schemaFile ? { schemaFile } : {}),
        signal: timeout.signal, timedOut: timeout.timedOut, timeoutMs: this.timeoutMs(),
        onSession: (id) => onMeta?.({ sessionId: id }),
      });
    } finally {
      if (schemaDir) await rm(schemaDir, { recursive: true, force: true });
    }
  }

  private timeoutMs(): number {
    return this.options.agentTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
  }

  private async withTimeout(signal: AbortSignal | undefined, turn: (timeout: AgentTimeout) => Promise<CodexTurn>): Promise<CodexTurn> {
    const timeout = startAgentTimeout(this.timeoutMs(), signal);
    try {
      return await turn(timeout);
    } catch (error) {
      // Our own timeout is a retryable agent failure, not a cancelled run.
      if (timeout.timedOut()) throw agentTimeoutError(this.timeoutMs());
      throw error;
    } finally {
      timeout.clear();
    }
  }

  /** One client per set of disabled MCP servers, because the SDK takes that setting per client. */
  private async client(call: WorkflowAgentCall): Promise<{ client: Codex; disabled: string[] }> {
    if (this.options.codex) return { client: this.options.codex, disabled: [] };
    this.servers ??= this.options.mcpServers ? Promise.resolve(this.options.mcpServers) : configuredMcpServers();
    const disabled = disabledMcpServers(await this.servers, this.options.mcp, call.options.access?.mcp);
    const key = JSON.stringify(disabled);
    let client = this.clients.get(key);
    if (!client) {
      const { config, ...rest } = this.options.codexOptions ?? {};
      const mcp = Object.fromEntries(disabled.map((name) => [name, { enabled: false }]));
      client = new Codex({ ...rest, ...(config || disabled.length ? { config: { ...config, ...(disabled.length ? { mcp_servers: mcp } : {}) } } : {}) });
      this.clients.set(key, client);
    }
    return { client, disabled };
  }

  private threadOptions(call: WorkflowAgentCall, workingDirectory: string): ThreadOptions {
    const { options } = this;
    const access = call.options.access;
    const network = access?.network === false ? false : options.networkAccessEnabled;
    const noWeb = access?.webSearch === false;
    const effort = (call.options.effort as ThreadOptions["modelReasoningEffort"]) ?? options.modelReasoningEffort;
    return {
      workingDirectory,
      sandboxMode: narrowSandbox(options.sandboxMode ?? "workspace-write", call),
      skipGitRepoCheck: options.skipGitRepoCheck ?? true,
      approvalPolicy: options.approvalPolicy ?? "never",
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(network !== undefined ? { networkAccessEnabled: network } : {}),
      ...(!noWeb && options.webSearchMode !== undefined ? { webSearchMode: options.webSearchMode } : {}),
      ...(noWeb ? { webSearchEnabled: false } : options.webSearchEnabled !== undefined ? { webSearchEnabled: options.webSearchEnabled } : {}),
      ...(effort !== undefined ? { modelReasoningEffort: effort } : {}),
      ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
    };
  }

  private report(turn: CodexTurn, onMeta: OnMeta | undefined): void {
    if (typeof turn.usage?.output_tokens !== "number") return;
    onMeta?.({ outputTokens: turn.usage.output_tokens, usage: priceUsage(toUsage(turn.usage), this.options.pricing) });
  }
}

function toUsage(usage: CodexUsage): AgentUsage {
  return {
    input: usage.input_tokens ?? 0, cachedInput: usage.cached_input_tokens ?? 0,
    cacheWrite: usage.cache_write_input_tokens ?? 0, output: usage.output_tokens,
  };
}

/**
 * Codex needs a strict JSON Schema. Claude workflow schemas are looser, so optional fields become nullable
 * in the copy sent here, and the runtime validates the result against the original.
 */
function turnOptions(call: WorkflowAgentCall, timeout: AgentTimeout): TurnOptions {
  return {
    ...(call.options.schema !== undefined ? { outputSchema: toStrictJsonSchema(call.options.schema) } : {}),
    ...(timeout.signal !== undefined ? { signal: timeout.signal } : {}),
  };
}

/** Runs one turn, reporting the session id early and the moment the model starts to respond. */
async function runTurn(thread: Thread, prompt: string, options: TurnOptions, onMeta: OnMeta | undefined): Promise<CodexTurn> {
  let reported = false;
  const reportSession = () => {
    const sessionId = thread.id;
    if (!sessionId || reported) return;
    reported = true;
    clearInterval(watch);
    try {
      onMeta?.({ sessionId });
    } catch {
      // A progress listener must not crash the timer or retry a paid turn.
    }
  };
  const watch = onMeta ? setInterval(reportSession, SESSION_CHECK_MS).unref() : undefined;
  try {
    if (typeof thread.runStreamed !== "function") return await thread.run(prompt, options);
    const { events } = await thread.runStreamed(prompt, options);
    let finalResponse = "";
    let usage: CodexUsage | null = null;
    let responding = false;
    for await (const event of events) {
      if (event.type === "thread.started") reportSession();
      if (!responding && event.type.startsWith("item.")) {
        responding = true;
        onMeta?.({ responding });
      }
      if (event.type === "turn.started") finalResponse = "";
      else if (event.type === "item.completed" && event.item.type === "agent_message") finalResponse = event.item.text;
      else if (event.type === "turn.completed") usage = event.usage;
      else if (event.type === "turn.failed") throw new Error(event.error.message);
    }
    return { finalResponse, usage };
  } finally {
    clearInterval(watch);
    // Even immediate failures and short turns can have a rollout.
    if (onMeta && !reported) reportSession();
  }
}

/**
 * Rewrites a (possibly loose) JSON Schema into OpenAI/Codex strict form: every object schema gets
 * `additionalProperties: false` and a `required` listing all of its properties. Properties that were
 * optional in the original schema are made nullable in the strict copy so the model can satisfy
 * OpenAI strict mode without changing the caller-visible loose schema semantics. Recurses through
 * `properties`, `items`, and `anyOf`/`oneOf`/`allOf`; `$defs`/`definitions`/`patternProperties` are
 * treated as maps of name -> subschema (recursed into their values only, so a def/pattern literally
 * named "properties" or "required" can't be mistaken for this node's own keys). A schema-valued
 * `additionalProperties` (e.g. `Record<string, T>`) is preserved (recursively strictified) rather
 * than forced to `false` — OpenAI strict mode may reject that outright, which is preferable to
 * silently limiting the model to `{}`. Leaves non-object schemas untouched.
 */
export function toStrictJsonSchema(schema: unknown): unknown {
  return strictify(schema);
}

// Keys whose *value* is a map of name -> subschema, not a schema node itself. Recursing into them
// as if they were schema nodes corrupts a def/pattern named e.g. "properties" or "required" (its
// value would be run through strictifyProperties/treated as this node's own additionalProperties).
const MAP_OF_SCHEMAS_KEYS = new Set(["$defs", "definitions", "patternProperties"]);

function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify);
  if (!node || typeof node !== "object") return node;

  const original = node as Record<string, unknown>;
  const originalRequired = stringSet(original.required);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(original)) {
    if (key === "properties") {
      out[key] = strictifyProperties(value, originalRequired);
    } else if (MAP_OF_SCHEMAS_KEYS.has(key)) {
      out[key] = strictifyMapOfSchemas(value);
    } else {
      out[key] = strictify(value);
    }
  }

  // additionalProperties may itself be a schema (map-type object, e.g. Record<string, T>) rather
  // than a boolean. Forcing it to `false` would silently make the strict copy accept only `{}`,
  // causing the model to emit empty objects that then fail loose-schema validation on retry after
  // retry. Preserve a schema-valued additionalProperties (already recursively strictified above by
  // the loop's `strictify(value)` branch) instead — OpenAI strict mode may reject such a schema
  // outright, which is an explicit, visible failure, unlike silently dropping the caller's data.
  const hasSchemaAdditionalProperties = out.additionalProperties !== null && typeof out.additionalProperties === "object";

  const type = out.type;
  const isObjectType = type === "object" || (Array.isArray(type) && type.includes("object"));
  if (out.properties && typeof out.properties === "object") {
    if (!hasSchemaAdditionalProperties) out.additionalProperties = false;
    out.required = Object.keys(out.properties as Record<string, unknown>);
  } else if (isObjectType) {
    if (!hasSchemaAdditionalProperties) out.additionalProperties = false;
  }
  return out;
}

// `properties` is a map of name -> subschema; strictify each subschema but keep the map shape.
function strictifyProperties(value: unknown, required: Set<string>): unknown {
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, subschema] of Object.entries(value as Record<string, unknown>)) {
    const strict = strictify(subschema);
    out[name] = required.has(name) ? strict : nullableSchema(strict);
  }
  return out;
}

// `$defs` / `definitions` / `patternProperties` are maps of name -> subschema too, but unlike
// `properties` their entries are never made optional/nullable — just strictify each value in place.
function strictifyMapOfSchemas(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, subschema] of Object.entries(value as Record<string, unknown>)) {
    out[name] = strictify(subschema);
  }
  return out;
}

function stringSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((item): item is string => typeof item === "string"));
}

function nullableSchema(schema: unknown): unknown {
  if (allowsNull(schema)) return schema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { anyOf: [schema, { type: "null" }] };
  }

  const out: Record<string, unknown> = { ...(schema as Record<string, unknown>) };

  // `type: [X, "null"]` alone doesn't help if `enum`/`const` still only lists the original values —
  // null would be allowed by `type` but rejected by `enum`, a self-contradictory schema. Fold null
  // into the value constraint itself instead.
  let enumTouched = false;
  if (Array.isArray(out.enum)) {
    out.enum = [...out.enum, null];
    enumTouched = true;
  } else if ("const" in out) {
    const constValue = out.const;
    delete out.const;
    out.enum = [constValue, null];
    enumTouched = true;
  }

  if (typeof out.type === "string") {
    out.type = [out.type, "null"];
    return out;
  }
  if (Array.isArray(out.type)) {
    out.type = [...out.type, "null"];
    return out;
  }
  if (Array.isArray(out.anyOf)) {
    out.anyOf = [...out.anyOf, { type: "null" }];
    return out;
  }
  if (Array.isArray(out.oneOf)) {
    out.oneOf = [...out.oneOf, { type: "null" }];
    return out;
  }
  if (enumTouched) return out;
  return { anyOf: [out, { type: "null" }] };
}

function allowsNull(schema: unknown): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const node = schema as Record<string, unknown>;
  if (node.type === "null") return true;
  if (Array.isArray(node.type) && node.type.includes("null")) return true;
  if (Array.isArray(node.enum) && node.enum.includes(null)) return true;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.some(allowsNull)) return true;
  }
  return false;
}

export function buildPrompt(call: WorkflowAgentCall, baseInstructions: string | undefined, inWorktree: boolean): string {
  return buildSubagentPrompt(call, { baseInstructions, backendName: "Codex", inWorktree });
}
