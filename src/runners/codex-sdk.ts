import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Codex, type CodexOptions, type SandboxMode, type Thread, type ThreadOptions } from "@openai/codex-sdk";
import { resolveBackendOptions } from "../providers/options.js";
import { DEFAULT_AUTO_COMPACT_TOKENS, type AgentChoice } from "../agent-settings.js";
import type { AgentUsage, UsagePricing, WorkflowAgentCall, WorkflowAgentMeta, WorkflowAgentOptions, WorkflowAgentRunner } from "../types.js";
import { priceUsage } from "../usage.js";
import { isMcpRestricted, listMcpServers, mcpOverrides, narrowSandbox, type McpServers } from "./access.js";
import { codexUsageSince, runCodexFork, type CodexTurn, type CodexUsage } from "./codex-fork.js";
import { buildSubagentPrompt, repairPrompt, sharedPromptParts } from "./prompt.js";
import { agentTimeoutError, DEFAULT_AGENT_TIMEOUT_MS, startAgentTimeout, type AgentTimeout } from "./turn-control.js";
import { createDetachedWorktree } from "./worktree.js";

type OnMeta = (meta: WorkflowAgentMeta) => void;
/** Everything needed to run Codex the same way through the SDK or directly. */
interface CodexTarget { client: Codex; command: string; overrides: string[]; env: NodeJS.ProcessEnv }
/** Listing takes about a second, so calls that start together share it. */
const serverListings = new Map<string, Promise<McpServers>>();
type TurnOptions = NonNullable<Parameters<Thread["run"]>[1]>;

const SESSION_CHECK_MS = 400;
const AUTO_COMPACT_CONFIG_KEY = "model_auto_compact_token_limit";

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
  mcpServers?: McpServers;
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
  /** Last reported total of each session, to tell a later turn or fork apart from what came before. */
  private readonly sessionUsage = new Map<string, CodexUsage>();
  readonly reportsResponding = true;

  constructor(private readonly options: CodexSdkAgentRunnerOptions = {}) {}

  canRetryRateLimit(call: WorkflowAgentCall): boolean {
    const thread = this.threadOptions(call, this.options.cwd ?? process.cwd());
    const noMcp = call.definition?.readOnly || this.options.mcp === false || call.options.access?.mcp === false;
    return thread.sandboxMode === "read-only" && thread.approvalPolicy === "never" &&
      thread.networkAccessEnabled === false && !!noMcp;
  }

  resolveOptions(options: WorkflowAgentOptions, choice: AgentChoice): WorkflowAgentOptions {
    return resolveBackendOptions(options, "codex", this.options.model, this.options.modelReasoningEffort, choice);
  }

  async run(call: WorkflowAgentCall, signal?: AbortSignal, onMeta?: OnMeta): Promise<unknown> {
    let sessionId: string | undefined;
    const track: OnMeta = (meta) => {
      sessionId = meta.sessionId ?? sessionId;
      onMeta?.(meta);
    };
    track({ backend: "codex" });
    const baseCwd = this.options.cwd ?? process.cwd();
    const worktree = call.options.isolation === "worktree" ? await createDetachedWorktree(baseCwd) : undefined;
    try {
      const threadOptions = this.threadOptions(call, worktree?.dir ?? baseCwd);
      const prompt = buildPrompt(call, this.options.baseInstructions, Boolean(worktree));
      const turn = await this.withTimeout(signal, async (timeout) => {
        const target = await this.client(call, threadOptions.workingDirectory);
        return call.forkFrom
          ? this.fork(call, call.forkFrom, prompt, threadOptions, target, timeout, track)
          : runTurn(target.client.startThread(threadOptions), prompt, turnOptions(call, timeout), track);
      });
      this.report(turn, onMeta, sessionId, call.forkFrom);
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
    this.report(turn, onMeta, sessionId, sessionId);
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
    this.report(turn, onMeta, sessionId);
    if (!sessionId) throw new Error("Codex did not report a session id");
    return sessionId;
  }

  private async fork(
    call: WorkflowAgentCall, sessionId: string, prompt: string, options: ThreadOptions, target: CodexTarget,
    timeout: AgentTimeout, onMeta: OnMeta | undefined,
  ): Promise<CodexTurn> {
    const schemaDir = call.options.schema ? await mkdtemp(path.join(os.tmpdir(), "codex-workflow-schema-")) : undefined;
    try {
      const schemaFile = schemaDir ? path.join(schemaDir, "schema.json") : undefined;
      if (schemaFile) await writeFile(schemaFile, JSON.stringify(toStrictJsonSchema(call.options.schema)));
      return await runCodexFork({
        command: target.command, env: target.env, overrides: target.overrides,
        sessionId, prompt, options,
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

  /** One client per set of overrides, because the SDK takes them per client. */
  private async client(call: WorkflowAgentCall, cwd = this.options.cwd ?? process.cwd()): Promise<CodexTarget> {
    const { codex, codexOptions = {} } = this.options;
    const command = this.options.command ?? process.env.CODEX_WORKFLOW_CODEX_COMMAND ?? codexOptions.codexPathOverride;
    const config = { [AUTO_COMPACT_CONFIG_KEY]: DEFAULT_AUTO_COMPACT_TOKENS, ...codexOptions.config };
    const configOverrides = [...(codexOptions.configOverrides ?? [])];
    if (call.autoCompactTokens !== undefined) {
      configOverrides.push(`${AUTO_COMPACT_CONFIG_KEY}=${call.autoCompactTokens}`);
    }
    const own = [
      ...flattenConfig(config), ...configOverrides,
      ...(codexOptions.baseUrl ? [`openai_base_url=${JSON.stringify(codexOptions.baseUrl)}`] : []),
    ];
    if (codex) return { client: codex, command: command ?? "codex", overrides: own, env: process.env };
    const base = { ...codexOptions, config, ...(command ? { codexPathOverride: command } : {}) };
    const bundled = command ? { executable: command, pathDirs: [] } : bundledCodex();
    const { executable } = bundled;
    const inherited = codexOptions.env ?? process.env;
    const env: NodeJS.ProcessEnv = {
      ...inherited, ...(codexOptions.apiKey ? { CODEX_API_KEY: codexOptions.apiKey } : {}),
      ...(bundled.pathDirs.length ? { PATH: [...bundled.pathDirs, inherited.PATH].filter(Boolean).join(path.delimiter) } : {}),
    };
    // MCP tools run outside the sandbox, so a read-only definition has to lose them as well.
    const rules = [this.options.mcp, call.options.access?.mcp, call.definition?.readOnly ? false : undefined];
    const servers = await this.mcpServers(executable, env, own, cwd, isMcpRestricted(...rules));
    const mcp = mcpOverrides(servers, ...rules);
    const key = JSON.stringify([call.autoCompactTokens, mcp]);
    const client = this.clients.get(key) ?? new Codex({ ...base, configOverrides: [...configOverrides, ...mcp] });
    this.clients.set(key, client);
    return { client, command: executable, overrides: [...own, ...mcp], env };
  }

  private async mcpServers(command: string, env: NodeJS.ProcessEnv, overrides: string[], cwd: string, restricted: boolean): Promise<McpServers> {
    if (this.options.mcpServers) return this.options.mcpServers;
    const key = JSON.stringify([command, cwd, overrides, restricted]);
    let listing = serverListings.get(key);
    if (!listing) {
      serverListings.set(key, listing = listMcpServers(command, cwd, env, overrides));
      listing.catch(() => serverListings.delete(key));
    }
    try {
      return await listing;
    } finally {
      // Config can change during a run. A stale list would leave a new server switched on.
      if (restricted && serverListings.get(key) === listing) serverListings.delete(key);
    }
  }

  private threadOptions(call: WorkflowAgentCall, workingDirectory: string): ThreadOptions {
    const { options } = this;
    const access = call.options.access;
    const network = access?.network === false ? false : options.networkAccessEnabled;
    const noWeb = access?.webSearch === false;
    const model = call.modelOverride ?? options.model;
    const effort = (call.options.effort as ThreadOptions["modelReasoningEffort"]) ?? options.modelReasoningEffort;
    return {
      workingDirectory,
      sandboxMode: narrowSandbox(options.sandboxMode ?? "workspace-write", call),
      skipGitRepoCheck: options.skipGitRepoCheck ?? true,
      approvalPolicy: options.approvalPolicy ?? "never",
      ...(model !== undefined ? { model } : {}),
      ...(network !== undefined ? { networkAccessEnabled: network } : {}),
      ...(!noWeb && options.webSearchMode !== undefined ? { webSearchMode: options.webSearchMode } : {}),
      ...(noWeb ? { webSearchEnabled: false } : options.webSearchEnabled !== undefined ? { webSearchEnabled: options.webSearchEnabled } : {}),
      ...(effort !== undefined ? { modelReasoningEffort: effort } : {}),
      ...(options.additionalDirectories !== undefined ? { additionalDirectories: options.additionalDirectories } : {}),
    };
  }

  /** `continues` is the session whose earlier usage this turn's total already contains. */
  private report(turn: CodexTurn, onMeta: OnMeta | undefined, sessionId?: string, continues?: string): void {
    if (typeof turn.usage?.output_tokens !== "number") return;
    const usage = codexUsageSince(turn.usage, continues ? this.sessionUsage.get(continues) : undefined);
    if (sessionId) this.sessionUsage.set(sessionId, turn.usage);
    onMeta?.({ outputTokens: usage.output_tokens, usage: priceUsage(toUsage(usage), this.options.pricing) });
  }
}

/** The SDK runs its own bundled Codex with extra tools on PATH, and its version can differ from the installed one. */
function bundledCodex(): { executable: string; pathDirs: string[] } {
  const { exec } = new Codex() as unknown as { exec?: { executablePath?: unknown; pathDirs?: unknown } };
  return {
    executable: typeof exec?.executablePath === "string" ? exec.executablePath : "codex",
    pathDirs: Array.isArray(exec?.pathDirs) ? exec.pathDirs.filter((dir): dir is string => typeof dir === "string") : [],
  };
}

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Same `key=value` form as the SDK, which does not export its own. */
export function flattenConfig(config: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(config).filter(([, value]) => value !== undefined).flatMap(([key, value]) => {
    const name = prefix ? `${prefix}.${key}` : key;
    return isTable(value) && Object.keys(value).length ? flattenConfig(value, name) : [`${name}=${toToml(value)}`];
  });
}

function toToml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toToml).join(", ")}]`;
  if (!isTable(value)) return JSON.stringify(value);
  const fields = Object.entries(value).filter(([, item]) => item !== undefined);
  return `{${fields.map(([key, item]) => `${/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)} = ${toToml(item)}`).join(", ")}}`;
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
      else if (event.type === "turn.failed") throw new Error(event.error.message, { cause: event.error });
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
