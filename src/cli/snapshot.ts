import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { journalDir, runsDir } from "../paths.js";
import { FileRunStore, rememberAgentResult, sanitizeRunId, type AgentCall, type RunRecord } from "../run-store.js";
import type { WorkflowJournalEntry, WorkflowProgressAgent, WorkflowProgressEvent } from "../types.js";
import { runEventsPath } from "../web/event-log.js";

export type { AgentCall } from "../run-store.js";

export interface AgentRow extends AgentCall {
  phase: string;
  result?: unknown;
}

export interface Snapshot {
  record: RunRecord;
  phases: string[];
  agents: AgentRow[];
  logs: string[];
}

function updateCall(previous: AgentCall | undefined, event: WorkflowProgressAgent, index: number): AgentCall {
  const at = event.observedAt;
  const startedAt = previous?.startedAt ?? (event.state === "started" ? at : undefined);
  const model = event.model ?? event.options?.model;
  const effort = event.effort ?? event.options?.effort;
  return {
    ...previous,
    ...(startedAt !== undefined && { startedAt }),
    ...(startedAt !== undefined && at !== undefined && event.state !== "started" &&
        { durationMs: Math.max(0, at - startedAt) }),
    index, key: event.key ?? previous?.key ?? `agent-${index}`,
    label: event.label, state: event.state,
    ...(event.phase && { phase: event.phase }),
    ...(event.backend && { backend: event.backend }),
    ...(event.sessionId && { sessionId: event.sessionId }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(event.prompt !== undefined && { prompt: event.prompt }),
    ...(event.error !== undefined && { error: event.error }),
    ...(event.usage && { usage: event.usage }),
  };
}

/** Persist invocation order and failure detail without copying the full journal into every run record. */
export function observeCall(calls: Map<number, AgentCall>, event: WorkflowProgressEvent): void {
  if (event.type !== "agent" || !event.index || !event.key) return;
  const call = updateCall(calls.get(event.index), event, event.index);
  if (call.state === "completed" || call.state === "cached") {
    delete call.prompt;
    rememberAgentResult(call, event.result);
  }
  calls.set(call.index, call);
}

function snapshot(record: RunRecord, rows: AgentRow[], phases: Iterable<string>, logs: string[]): Snapshot {
  const names = new Set([...(record.declaredPhases ?? []), ...(record.phases ?? []), ...phases]);
  const keys = new Set<string>();
  const agents = rows.sort((a, b) => a.index - b.index).map((row) => {
    names.add(row.phase);
    if (keys.has(row.key)) return { ...row, key: `${row.key}:${row.index}` };
    keys.add(row.key);
    return row;
  });
  return { record, phases: [...names], agents, logs };
}

/** Live records contain only the launch settings. Read new, complete JSONL lines on each poll. */
class LiveProgress {
  private offset = 0;
  private inode: number | undefined;
  private readonly phases = new Set<string>();
  private readonly logs: string[] = [];
  private readonly calls = new Map<number, AgentRow>();
  private polling: Promise<Snapshot> | undefined;

  constructor(readonly record: RunRecord) {}

  read(file: string): Promise<Snapshot> {
    this.polling ??= this.refresh(file).finally(() => { this.polling = undefined; });
    return this.polling;
  }

  private async refresh(file: string): Promise<Snapshot> {
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) {
      if (this.inode !== info.ino || info.size < this.offset) {
        this.offset = 0;
        this.inode = info.ino;
        this.phases.clear();
        this.logs.length = 0;
        this.calls.clear();
      }
      if (info.size > this.offset) await this.tail(file, info.size);
    }
    return snapshot(this.record, [...this.calls.values()], this.phases, [...this.logs]);
  }

  private async tail(file: string, size: number): Promise<void> {
    // Completion removes the event log. The next poll will read the final record.
    const handle = await open(file, "r").catch(() => undefined);
    if (!handle) return;
    try {
      const stream = handle.createReadStream({ start: this.offset, end: size - 1, autoClose: false, encoding: "utf8" });
      let partial = "";
      for await (const chunk of stream) {
        const lines = (partial + chunk).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          this.offset += Buffer.byteLength(line) + 1;
          if (!line) continue;
          try {
            const message = JSON.parse(line);
            if (message?.runId !== this.record.runId) continue;
            // During resume the new record is committed just before the old log is truncated.
            if (message.type === "run-meta" && message.record?.startedAt !== this.record.startedAt) {
              this.offset = 0;
              return;
            }
            if (message.type === "progress") this.observe(message.event);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
      }
    } finally {
      await handle.close();
    }
  }

  private observe(event: WorkflowProgressEvent): void {
    if (event?.type === "phase" && typeof event.title === "string") this.phases.add(event.title);
    if (event?.type === "log" && typeof event.message === "string") this.logs.push(event.message);
    if (event?.type !== "agent" || typeof event.label !== "string") return;
    // Legacy events lacked an ordinal. Prefer their journal key as a fallback identity.
    const index = event.index ?? [...this.calls.values()].find(a => a.key === event.key)?.index ?? this.calls.size + 1;
    const call = updateCall(this.calls.get(index), event, index);
    this.calls.set(index, {
      ...call, phase: call.phase ?? "Other",
      ...(event.result !== undefined && { result: event.result }),
    });
  }
}

async function readJournal(dir: string, runId: string): Promise<Map<string, WorkflowJournalEntry>> {
  const entries = new Map<string, WorkflowJournalEntry>();
  const folder = path.join(dir, runId);
  if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) return entries;
  const files = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    try {
      const entry: WorkflowJournalEntry = JSON.parse(await readFile(path.join(folder, file.name), "utf8"));
      if (entry?.runId === runId && entry.options && typeof entry.key === "string") entries.set(entry.key, entry);
    } catch {
      // A missing or corrupt journal item must not hide the rest of the run.
    }
  }
  return entries;
}

function legacyCalls(record: RunRecord, journal: Map<string, WorkflowJournalEntry>): AgentCall[] {
  const calls: AgentCall[] = (record.failures ?? []).map(failure => ({ ...failure, state: "failed" }));
  const taken = new Set(calls.map(call => call.index));
  let index = 0;
  for (const { key, options, createdAt } of [...journal.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    do { index++; } while (taken.has(index));
    calls.push({
      index, key, label: options.label ?? "agent", phase: options.phase ?? "Other",
      state: record.cacheHits && createdAt < record.startedAt ? "cached" : "completed",
    });
  }
  return calls;
}

async function history(record: RunRecord, directory: string): Promise<Snapshot> {
  const journal = await readJournal(directory, record.runId);
  const calls = record.agentCalls ?? legacyCalls(record, journal);
  const rows = calls.map(({ resultOverride, ...call }): AgentRow => {
    const entry = call.state === "completed" || call.state === "cached" ? journal.get(call.key) : undefined;
    return {
      ...(entry?.backend && { backend: entry.backend }),
      ...(entry?.sessionId && { sessionId: entry.sessionId }),
      ...(entry?.options.model && { model: entry.options.model }),
      ...(entry?.options.effort && { effort: entry.options.effort }),
      ...(entry && { prompt: entry.prompt, result: entry.result }),
      ...(resultOverride && { result: resultOverride.value }),
      ...call,
      phase: call.phase ?? entry?.options.phase ?? "Other",
      state: call.state === "started" ? "skipped" : call.state,
    };
  });
  return snapshot(record, rows, [], record.logs ?? []);
}

function validId(id: string): boolean {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && id === sanitizeRunId(id);
}

function validRecord(record: RunRecord | undefined, id: string): record is RunRecord {
  return record?.runId === id && typeof record.name === "string" && Number.isFinite(record.startedAt)
    && ["running", "completed", "cancelled", "failed"].includes(record.status)
    && [record.logs, record.phases, record.declaredPhases].every(items =>
      items === undefined || (Array.isArray(items) && items.every(value => typeof value === "string")))
    && [record.failures, record.agentCalls].every(items =>
      items === undefined || (Array.isArray(items) && items.every(call =>
        typeof call?.key === "string" && typeof call.label === "string" && Number.isInteger(call.index))));
}

export class SnapshotReader {
  private readonly store: FileRunStore;
  private records: RunRecord[] = [];
  private directoryStamp: bigint | undefined;
  private live: LiveProgress | undefined;
  private last: Snapshot | undefined;

  constructor(private readonly dataDir: string, private readonly session?: string) {
    this.store = new FileRunStore(runsDir(dataDir));
  }

  async list(): Promise<RunRecord[]> {
    // FileRunStore writes by atomic rename. Appending progress leaves the directory unchanged.
    const directory = runsDir(this.dataDir);
    const info = await lstat(directory, { bigint: true }).catch(() => undefined);
    if (!info?.isDirectory()) return [];
    if (this.directoryStamp === info.mtimeNs) return this.records;
    const records: RunRecord[] = [];
    const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const id = file.name.slice(0, -5);
      if (!validId(id)) continue;
      const record = await this.store.get(id);
      if (validRecord(record, id) && (!this.session || record.workflowSession === this.session)) records.push(record);
    }
    this.directoryStamp = info.mtimeNs;
    this.records = records.sort((a, b) => b.startedAt - a.startedAt);
    return this.records;
  }

  async load(runId: string): Promise<Snapshot | undefined> {
    if (!validId(runId)) return;
    const record = (await this.list()).find(item => item.runId === runId);
    if (!record) return;
    if (record.status === "running") {
      if (this.live?.record.runId !== runId || this.live.record.startedAt !== record.startedAt) {
        this.live = new LiveProgress(record);
      }
      return this.live.read(runEventsPath(this.dataDir, runId));
    }
    if (this.last?.record !== record) this.last = await history(record, journalDir(this.dataDir));
    return this.last;
  }
}
