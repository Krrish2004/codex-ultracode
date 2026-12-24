import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CHECK_TIMEOUT_MS, isCheckArgv, runCheck, type Check } from "./cli/check.js";
import { WorkflowInputError } from "./errors.js";

export interface Finding {
  id: number;
  kind: "finding" | "decision";
  text: string;
  source: string;
  author: string;
  confidence: number;
  createdAt: string;
  /** The entry that replaced this one. */
  supersededBy: number | null;
}

/** `submitted` means finished without a check, waiting for a person to approve it. */
export type TaskStatus = "open" | "claimed" | "submitted" | "done" | "failed";

export interface BoardTask {
  id: number;
  title: string;
  detail: string;
  status: TaskStatus;
  dependsOn: number[];
  /** Every dependency is done and nobody holds the task. */
  ready: boolean;
  check: string[] | null;
  owner: string | null;
  attempts: number;
  maxAttempts: number;
  evidence: string | null;
  leaseUntil: string | null;
}

export interface BoardOptions {
  /** The caller may repeat its earlier calls, as a resumed run does. */
  repeats?: boolean;
  cwd: string;
  author?: string;
  /** Whether new tasks may name a command to run on this machine. */
  allowChecks?: boolean;
  /** Whether completing a task may run its check. Defaults to true. */
  runChecks?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}

type Row = Record<string, SQLInputValue>;
type Fields = Record<string, unknown>;

const MAX_TEXT = 8_000;
const MAX_LEASE_SECONDS = 24 * 60 * 60;
const DEFAULT_LEASE_SECONDS = 15 * 60;
const DEFAULT_ATTEMPTS = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, author TEXT NOT NULL,
  confidence REAL NOT NULL, created_at INTEGER NOT NULL, superseded_by INTEGER REFERENCES findings(id)
) STRICT;
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, detail TEXT NOT NULL, check_argv TEXT,
  status TEXT NOT NULL DEFAULT 'open', owner TEXT, token TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL, evidence TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id), depends_on INTEGER NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on)
) STRICT;`;

const READY = `status = 'open' AND NOT EXISTS (
  SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on WHERE d.task_id = tasks.id AND p.status != 'done')`;

export function boardPath(dataDir: string, project: string): string {
  return path.join(dataDir, "boards", `${createHash("sha256").update(project).digest("hex").slice(0, 32)}.sqlite`);
}

/** Findings, decisions and tasks shared by every run in one project. */
export class Board {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(file: string, private readonly options: BoardOptions) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.now = options.now ?? Date.now;
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Dispatches the `board.*` script calls and the matching MCP tools. */
  async call(action: string, payload: unknown): Promise<unknown> {
    const fields = (payload ?? {}) as Fields;
    if (typeof fields !== "object" || Array.isArray(fields)) throw new WorkflowInputError(`board.${action}() takes an object`);
    switch (action) {
      case "record": return this.record(fields);
      case "find": return this.find(fields);
      case "addTask": return this.addTask(fields);
      case "tasks": return this.tasks(fields);
      case "claim": return this.claim(fields);
      case "renew": return this.renew(fields);
      case "release": return this.release(fields);
      case "complete": return this.complete(fields);
      default: throw new WorkflowInputError(`Unknown board action: ${action}`);
    }
  }

  record(fields: Fields): Finding {
    const kind = fields.kind ?? "finding";
    if (kind !== "finding" && kind !== "decision") throw new WorkflowInputError('kind must be "finding" or "decision"');
    const confidence = fields.confidence ?? 0.5;
    if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) {
      throw new WorkflowInputError("confidence must be a number from 0 to 1");
    }
    const text = textField(fields, "text");
    const source = textField(fields, "source");
    const supersedes = fields.supersedes === undefined ? undefined : idField(fields.supersedes, "supersedes");
    const author = textField(fields, "author", this.options.author ?? "unknown");
    return this.transaction(() => {
      // Resuming a run repeats its calls, so an identical entry is returned instead of duplicated.
      // That includes one this run has replaced since, which must stay replaced.
      const same = this.one(`SELECT * FROM findings WHERE kind = ? AND text = ? AND source = ? AND (superseded_by IS NULL OR (? AND author = ?))
        ORDER BY superseded_by IS NULL DESC, id DESC LIMIT 1`, kind, text, source, this.options.repeats ? 1 : 0, author);
      if (same) {
        if (supersedes !== undefined && same.superseded_by === null) {
          if (!this.one("SELECT id FROM findings WHERE id = ?", supersedes)) throw new WorkflowInputError(`entry ${supersedes} does not exist`);
          this.db.prepare("UPDATE findings SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL AND id != ?").run(same.id!, supersedes, same.id!);
        }
        return toFinding(same);
      }
      const { lastInsertRowid } = this.db.prepare(
        "INSERT INTO findings (kind, text, source, author, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(kind, text, source, author, confidence, this.now());
      if (supersedes !== undefined) {
        const { changes } = this.db.prepare("UPDATE findings SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL AND id != ?")
          .run(lastInsertRowid, supersedes, lastInsertRowid);
        if (!changes) throw new WorkflowInputError(`entry ${supersedes} does not exist or was already replaced`);
      }
      return toFinding(this.one("SELECT * FROM findings WHERE id = ?", lastInsertRowid)!);
    });
  }

  find(fields: Fields = {}): Finding[] {
    const query = typeof fields.query === "string" ? fields.query.trim() : "";
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const kind = typeof fields.kind === "string" ? fields.kind : null;
    return this.db.prepare(
      `SELECT * FROM findings WHERE (text LIKE ? ESCAPE '\\' OR source LIKE ? ESCAPE '\\') AND (? IS NULL OR kind = ?)
       AND (? OR superseded_by IS NULL) ORDER BY confidence DESC, id DESC LIMIT ?`,
    ).all(pattern, pattern, kind, kind, fields.includeReplaced === true ? 1 : 0, limitField(fields.limit)).map((row) => toFinding(row as Row));
  }

  addTask(fields: Fields): BoardTask {
    const title = textField(fields, "title");
    const check = fields.check ?? null;
    if (check !== null) {
      if (!this.options.allowChecks) throw new WorkflowInputError("a check command can only be set from the command line or a trusted script");
      if (!isCheckArgv(check)) throw new WorkflowInputError('check must be an argument array such as ["npm", "test"]');
    }
    const maxAttempts = fields.maxAttempts ?? DEFAULT_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || (maxAttempts as number) < 1) throw new WorkflowInputError("maxAttempts must be a positive integer");
    if (fields.dependsOn !== undefined && !Array.isArray(fields.dependsOn)) throw new WorkflowInputError("dependsOn must be an array of task ids");
    const dependsOn = [...new Set((fields.dependsOn as unknown[] | undefined ?? []).map((id) => idField(id, "dependsOn")))];
    const key = textField(fields, "key", title);
    return this.transaction(() => {
      const same = this.one("SELECT id, check_argv FROM tasks WHERE key = ?", key);
      if (same) {
        // Returning it silently would drop the check that was just asked for.
        if ((same.check_argv ?? null) !== (check ? JSON.stringify(check) : null)) {
          throw new WorkflowInputError(`task ${String(same.id)} already has this title or key but a different check. Use another title`);
        }
        return this.task(Number(same.id));
      }
      for (const id of dependsOn) this.task(id);
      // Dependencies must already exist, so the graph cannot contain a cycle.
      const { lastInsertRowid } = this.db.prepare(
        "INSERT INTO tasks (key, title, detail, check_argv, max_attempts, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(key, title, textField(fields, "detail", ""), check ? JSON.stringify(check) : null, maxAttempts as number, this.now());
      for (const id of dependsOn) this.db.prepare("INSERT INTO task_deps VALUES (?, ?)").run(lastInsertRowid, id);
      return this.task(Number(lastInsertRowid));
    });
  }

  tasks(fields: Fields = {}): BoardTask[] {
    return this.transaction(() => {
      this.expireLeases();
      const status = typeof fields.status === "string" ? fields.status : null;
      return this.db.prepare("SELECT id FROM tasks WHERE ? IS NULL OR status = ? ORDER BY status = 'done', CASE status WHEN 'done' THEN -id ELSE id END LIMIT ?")
        .all(status, status, limitField(fields.limit)).map((row) => this.task(Number((row as Row).id)));
    });
  }

  /** Takes one ready task. Returns null when none is ready. The token is needed to finish it. */
  claim(fields: Fields = {}): (BoardTask & { token: string }) | null {
    const owner = textField(fields, "owner", this.options.author ?? "unknown");
    const lease = leaseMs(fields.leaseSeconds);
    const wanted = fields.id === undefined ? null : idField(fields.id, "id");
    return this.transaction(() => {
      this.expireLeases();
      const next = this.one(`SELECT id FROM tasks WHERE ${READY} AND (? IS NULL OR id = ?) ORDER BY id LIMIT 1`, wanted, wanted);
      if (!next) return null;
      const token = randomUUID();
      this.db.prepare("UPDATE tasks SET status = 'claimed', owner = ?, token = ?, lease_until = ?, attempts = attempts + 1 WHERE id = ?")
        .run(owner, token, this.now() + lease, next.id!);
      return { ...this.task(Number(next.id)), token };
    });
  }

  renew(fields: Fields): BoardTask {
    const lease = leaseMs(fields.leaseSeconds);
    return this.transaction(() => {
      const task = this.held(fields.token);
      this.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(this.now() + lease, task.id!);
      return this.task(Number(task.id));
    });
  }

  release(fields: Fields): BoardTask {
    return this.transaction(() => {
      const task = this.held(fields.token);
      this.giveBack(task);
      return this.task(Number(task.id));
    });
  }

  /** Closes a task only when its check exits 0. A task without a check waits for a person to approve it. */
  async complete(fields: Fields): Promise<{ task: BoardTask; check: Check | null }> {
    const evidence = textField(fields, "evidence", "");
    const held = this.transaction(() => {
      const task = this.held(fields.token);
      if (task.check_argv === null && !evidence) throw new WorkflowInputError("evidence is required because this task has no check");
      if (task.check_argv !== null && this.options.runChecks === false) {
        throw new WorkflowInputError("this task has a check that may not run here; finish it with `codex-workflow tasks complete <token>`");
      }
      // Hold the task for as long as the check can run.
      this.db.prepare("UPDATE tasks SET lease_until = max(lease_until, ?) WHERE id = ?").run(this.now() + CHECK_TIMEOUT_MS * 2, task.id!);
      return task;
    });
    const check = held.check_argv === null ? null
      : await runCheck(JSON.parse(String(held.check_argv)) as string[], this.options.cwd, this.options.signal);
    // A cancelled check proves nothing, so it must not count as a failed attempt.
    this.options.signal?.throwIfAborted();
    return this.transaction(() => {
      const task = this.held(fields.token);
      if (check && !check.passed) {
        this.giveBack(task, `Check failed: ${check.detail}\n${(check.stderr || check.stdout).slice(-2000)}`);
      } else {
        this.db.prepare("UPDATE tasks SET status = ?, token = NULL, lease_until = NULL, evidence = ?, finished_at = ? WHERE id = ?")
          .run(check ? "done" : "submitted", [evidence && `Claimed: ${evidence.replace(/\s*[\r\n]+\s*/g, " ")}`, check ? `Check passed: ${check.detail}` : ""].filter(Boolean).join("\n"), this.now(), task.id!);
      }
      return { task: this.task(Number(task.id)), check };
    });
  }

  /** A person's decision. Not reachable from scripts or MCP. */
  review(id: number, approve: boolean): BoardTask {
    return this.transaction(() => {
      const { changes } = approve
        ? this.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ? AND status = 'submitted'").run(id)
        : this.db.prepare("UPDATE tasks SET status = 'open', owner = NULL, attempts = 0 WHERE id = ? AND status IN ('submitted', 'failed')").run(id);
      if (!changes) throw new WorkflowInputError(`task ${id} is not waiting for ${approve ? "approval" : "a decision"}`);
      return this.task(id);
    });
  }

  private held(token: unknown): Row {
    const task = typeof token === "string" ? this.one("SELECT * FROM tasks WHERE token = ? AND status = 'claimed'", token) : undefined;
    if (!task || Number(task.lease_until) <= this.now()) throw new WorkflowInputError("this claim has expired or is not valid; claim the task again");
    return task;
  }

  private giveBack(task: Row, evidence: string | null = null): void {
    const spent = Number(task.attempts) >= Number(task.max_attempts);
    this.db.prepare("UPDATE tasks SET status = ?, owner = NULL, token = NULL, lease_until = NULL, evidence = coalesce(?, evidence) WHERE id = ?")
      .run(spent ? "failed" : "open", evidence, task.id!);
  }

  private expireLeases(): void {
    for (const task of this.db.prepare("SELECT * FROM tasks WHERE status = 'claimed' AND lease_until <= ?").all(this.now())) {
      this.giveBack(task as Row, "The last claim expired before the task was finished.");
    }
  }

  private task(id: number): BoardTask {
    const row = this.one(`SELECT *, (${READY}) AS ready FROM tasks WHERE id = ?`, id);
    if (!row) throw new WorkflowInputError(`task ${id} does not exist`);
    const deps = this.db.prepare("SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on").all(id);
    return {
      id, title: String(row.title), detail: String(row.detail), status: row.status as TaskStatus,
      dependsOn: deps.map((dep) => Number((dep as Row).depends_on)), ready: row.ready === 1,
      check: row.check_argv === null ? null : JSON.parse(String(row.check_argv)) as string[],
      owner: row.owner as string | null, attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
      evidence: row.evidence as string | null, leaseUntil: row.lease_until === null ? null : isoDate(row.lease_until),
    };
  }

  private one(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...values) as Row | undefined;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function toFinding(row: Row): Finding {
  return {
    id: Number(row.id), kind: row.kind as Finding["kind"], text: String(row.text), source: String(row.source),
    author: String(row.author), confidence: Number(row.confidence), createdAt: isoDate(row.created_at),
    supersededBy: row.superseded_by === null ? null : Number(row.superseded_by),
  };
}

function isoDate(value: SQLInputValue | undefined): string {
  return new Date(Number(value)).toISOString();
}

function textField(fields: Fields, name: string, fallback?: string): string {
  const value = fields[name] ?? fallback;
  if (typeof value !== "string" || (!value.trim() && fallback === undefined)) throw new WorkflowInputError(`${name} is required`);
  if (value.length > MAX_TEXT) throw new WorkflowInputError(`${name} must be at most ${MAX_TEXT} characters`);
  return value.trim();
}

function idField(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new WorkflowInputError(`${name} must be a positive id`);
  return value as number;
}

function limitField(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? Math.min(value as number, 500) : 100;
}

function leaseMs(value: unknown): number {
  const seconds = value ?? DEFAULT_LEASE_SECONDS;
  if (typeof seconds !== "number" || !(seconds >= 1 && seconds <= MAX_LEASE_SECONDS)) {
    throw new WorkflowInputError(`leaseSeconds must be from 1 to ${MAX_LEASE_SECONDS}`);
  }
  return Math.round(seconds * 1000);
}
