import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { RunRecord } from "../run-store.js";
import { defaultSessionsDir } from "../web/session-linker.js";
import { parseCodexSession } from "../web/session-parser.js";
import type { AgentRow } from "./snapshot.js";

const ROLLOUT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TAIL = 256 * 1024;
const MAX_TOOLS = 6;
const MISS_DELAY = 3000;
const DAY = 86_400_000;

function candidateDates(id: string, startedAt: number): string[] {
  // UUIDv7 records the original thread creation time, even after a much later resume.
  const millis = id[14] === "7" ? Number.parseInt(id.slice(0, 13).replace("-", ""), 16) : startedAt;
  const dates = new Set<string>();
  for (const start of [millis, startedAt]) {
    for (const delta of [0, -DAY, DAY]) {
      dates.add(new Date(start + delta).toISOString().slice(0, 10).replaceAll("-", "/"));
    }
  }
  return [...dates];
}

// The web linker's fallback can inspect unrelated rollouts. For the terminal use exact IDs only.
async function findRollout(base: string, id: string, startedAt: number): Promise<string | undefined> {
  const root = await realpath(base);
  for (const date of candidateDates(id, startedAt)) {
    const folder = path.join(root, date);
    if (await realpath(folder).catch(() => "") !== folder) continue;
    const files = await readdir(folder, {withFileTypes: true});
    const match = files.find(file => file.isFile() && file.name.startsWith("rollout-") && file.name.endsWith("-" + id + ".jsonl"));
    if (match) return path.join(folder, match.name);
  }
  return undefined;
}

function summarize(raw: string, id: string, active: boolean): string[] {
  const {items, usage, meta} = parseCodexSession(raw);
  if (meta.id && meta.id !== id) return [];
  const replies = new Set(items.flatMap(item => item.kind === "function_call_output" && item.callId ? [item.callId] : []));
  const lines: string[] = [];
  for (const item of items) {
    if (item.kind === "function_call") {
      const tool = /^[a-zA-Z0-9_.:/-]+$/.test(item.name) ? item.name.slice(0, 48) : "Tool";
      const state = item.callId && replies.has(item.callId) ? "returned" : active ? "awaiting result" : "recorded";
      lines.push(tool + " · " + state);
    } else if (item.kind === "web_search") {
      const state = ["completed", "failed", "searching", "in_progress"].find(value => item.status === value);
      lines.push("Web search · " + (state ?? "recorded"));
    }
  }
  const recent = lines.slice(-MAX_TOOLS);
  if (usage?.totalTokens !== undefined) recent.push(usage.totalTokens.toLocaleString("en-US") + " tokens");
  return recent;
}

async function readTail(file: string, size: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const start = Math.max(0, size - MAX_TAIL);
    const {buffer, bytesRead} = await handle.read(Buffer.allocUnsafe(size - start), 0, size - start, start);
    const raw = buffer.toString("utf8", 0, bytesRead);
    return start === 0 ? raw : raw.slice(raw.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
}

/** Only keep displayable tool metadata for the currently viewed session. */
export class ActivityReader {
  private cached: {id: string; file: string; stamp: string; lines: string[]} | undefined;
  private miss: {id: string; until: number} | undefined;

  constructor(private readonly base = process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, "sessions") : defaultSessionsDir()) {}

  async read(record: RunRecord, agent: AgentRow): Promise<string[]> {
    const id = agent.sessionId;
    if (record.fakeAgent || (agent.backend && agent.backend !== "codex") || typeof id !== "string" || !ROLLOUT_ID.test(id)) return [];
    if (this.miss?.id === id && this.miss.until > Date.now()) return [];
    try {
      const old = this.cached?.id === id ? this.cached : undefined;
      const file = old?.file ?? await findRollout(this.base, id, record.startedAt);
      if (file && await realpath(file) === file) {
        const info = await lstat(file, {bigint:true});
        if (info.isFile()) {
          const stamp = [info.ino, info.mtimeNs, info.size, agent.state].join(":");
          if (old?.stamp === stamp) return old.lines;
          const lines = summarize(await readTail(file, Number(info.size)), id, agent.state === "started");
          this.cached = {id, file, stamp, lines};
          return lines;
        }
      }
    } catch {
      // Session recording can be unavailable, incomplete or removed during a run.
    }
    this.cached = undefined;
    this.miss = {id, until: Date.now() + MISS_DELAY};
    return [];
  }
}
