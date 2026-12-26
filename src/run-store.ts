import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentSettings } from "./agent-settings.js";
import { atomicWriteFile } from "./atomic-file.js";
import { FileWorkflowJournal } from "./journal.js";
import { journalDir } from "./paths.js";
import type { AgentFailure, AgentUsage, WorkflowProgressAgent } from "./types.js";
import type { WorkflowSourceKind } from "./workflow-tool.js";

export type RunRecordStatus = "running" | "completed" | "failed" | "cancelled";

/**
 * Runner configuration a run used. A run resolves its backends/models from a provider config, so this
 * records the config file (path + a secret-free content hash) and the run-level default provider, which
 * is all `resume` needs to reload the same routing. The journal cache key is provider/model-aware, so
 * cached agents replay regardless; only re-run agents go through the (re-loaded) config.
 */
export interface RunnerConfig {
  /** Provider config file this run loaded (`--config` or discovered), so `resume` reloads the same one. */
  configPath?: string;
  /** Secret-free content hash of the loaded provider config — `resume` warns if it has since drifted. */
  configHash?: string;
  /** Run-level default provider name (`--provider`) selected from the config. */
  defaultProvider?: string;
  /** Snapshot of the operator overrides in effect when the run started. */
  agentSettings?: AgentSettings;
}

/** Per-invocation identity. Multiple invocations can share a journal key. */
export interface AgentCall {
  startedAt?: number;
  durationMs?: number;
  index: number;
  key: string;
  label: string;
  phase?: string;
  state: WorkflowProgressAgent["state"];
  backend?: string;
  sessionId?: string;
  model?: string;
  effort?: string;
  error?: string;
  usage?: AgentUsage;
  /** Only needed when there is no successful journal entry. */
  prompt?: string;
  /** A result displaced by another invocation with the same key. An empty object represents undefined. */
  resultOverride?: AgentResultOverride;
}

interface AgentResultOverride {
  value?: unknown;
}

// Keep live results off the manifest until it can be compared with the final journal.
const observedResults = new WeakMap<AgentCall, AgentResultOverride>();

export function rememberAgentResult(call: AgentCall, result: unknown): void {
  observedResults.set(call, { value: result });
}

export interface RunRecord {
  runId: string;
  /** Owning Codex chat, independent of individual agent backend sessions. */
  workflowSession?: string | undefined;
  name: string;
  description?: string;
  status: RunRecordStatus;
  source: WorkflowSourceKind;
  scriptPath?: string;
  cwd?: string;
  fakeAgent?: boolean;
  /** Run created by the bundled implementation command, eligible for patch review and application. */
  implementation?: boolean;
  limits?: {
    concurrency?: number;
    maxAgents?: number;
    tokenBudget?: number | null;
    agentMaxAttempts?: number;
    agentTimeoutMs?: number;
    workflowIdleTimeoutMs?: number | null;
  };
  agentCalls?: AgentCall[];
  /** A failed replay retains the previous completed result. */
  lastResume?: { status: "failed" | "cancelled"; at: number; error?: string };
  /** Runner config this run used (backend/model/gemini-command) — lets `resume` reuse it. */
  runner?: RunnerConfig;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  agentCount?: number;
  cacheHits?: number;
  usage?: AgentUsage;
  /** Script ran in strict mode. A resume keeps it on. */
  strict?: boolean;
  /** Count of agents that failed after exhausting retries. */
  failureCount?: number;
  /**
   * Detail of agents that failed after exhausting retries. Failed agents are deliberately NOT
   * journaled (so `--resume` re-attempts them), so this is the only place their detail is persisted —
   * promoted here from the in-memory run result so the viewer can render them as historical nodes.
   */
  failures?: AgentFailure[];
  /** Declared pipeline (meta.phases titles, in order) — the canonical phase order for the viewer. */
  declaredPhases?: string[];
  phases?: string[];
  logs?: string[];
  error?: string;
  /** The arguments passed into the workflow (the `args` value). Shown in the viewer. */
  args?: unknown;
  /** The workflow's final return value (what the script `return`ed). Shown in the viewer. */
  result?: unknown;
}

/**
 * Tiny file-backed history of workflow runs, one JSON document per run under `<dir>`. Powers the
 * CLI `runs` / `show` commands so completed runs can be browsed after the process exits.
 */
export class FileRunStore {
  constructor(private readonly dir: string) {}

  async save(record: RunRecord): Promise<void> {
    const saved = record.agentCalls
      ? { ...record, agentCalls: await this.withResultOverrides(record.runId, record.agentCalls) }
      : record;
    await atomicWriteFile(this.recordPath(record.runId), `${JSON.stringify(saved, null, 2)}\n`);
  }

  private async withResultOverrides(runId: string, agentCalls: AgentCall[]): Promise<AgentCall[]> {
    const firstResults = new Map<string, AgentResultOverride>();
    const collisions = new Set<string>();
    for (const call of agentCalls) {
      if (collisions.has(call.key)) continue;
      const result = observedResults.get(call);
      if (!result) continue;
      const first = firstResults.get(call.key);
      if (!first) firstResults.set(call.key, result);
      else if (!isDeepStrictEqual(first.value, result.value)) collisions.add(call.key);
    }
    if (!collisions.size) return agentCalls;

    // The last progress event may be a cache hit or follow a failed write. Read the actual winner.
    const journal = new FileWorkflowJournal(journalDir(path.dirname(this.dir)));
    const entries = new Map(await Promise.all([...collisions].map(async key =>
      [key, await journal.get(runId, key)] as const)));
    return agentCalls.map(call => {
      const result = observedResults.get(call);
      if (!result || !collisions.has(call.key)) return call;
      const entry = entries.get(call.key);
      if (entry?.runId === runId && entry.key === call.key && isDeepStrictEqual(entry.result, result.value)) return call;
      return { ...call, resultOverride: result };
    });
  }

  /** Merges a partial update into an existing record (no-op if the run is unknown). */
  async update(runId: string, patch: Partial<RunRecord>): Promise<void> {
    const existing = await this.get(runId);
    if (!existing) return;
    await this.save({ ...existing, ...patch });
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.recordPath(runId), "utf8")) as RunRecord;
    } catch {
      return undefined;
    }
  }

  /** Returns all records, newest first. */
  async list(): Promise<RunRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }
    const records: RunRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        records.push(JSON.parse(await readFile(path.join(this.dir, entry), "utf8")) as RunRecord);
      } catch {
        // Skip unreadable records.
      }
    }
    return records.sort((a, b) => b.startedAt - a.startedAt);
  }

  private recordPath(runId: string): string {
    return path.join(this.dir, `${sanitizeRunId(runId)}.json`);
  }
}

/** Maps a runId to a filesystem-safe basename, shared by the record file and its live-events file. */
export function sanitizeRunId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9_.-]/g, "_");
}
