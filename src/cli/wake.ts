import path from "node:path";
import { readTrustedFileSync, trustedDirectory } from "../ipc/permissions.js";
import { discoverLocal, exchangeLocal, listenLocal, mailboxEndpoint } from "../ipc/transport.js";
import { runsDir, workflowDataDir } from "../paths.js";
import { isRunLockHeld } from "../run-lock.js";
import type { RunRecord } from "../run-store.js";
import { projectRoot, workflowSession } from "./ultracode.js";

const limits = { timeoutMs: 2000, requestBytes: 96, replyBytes: 2 };
const runPattern = /^wf_[a-zA-Z0-9_-]{2,61}$/;
const terminal = new Set(["completed", "partial", "failed", "cancelled", "interrupted"]);

export function mailboxProject(runtime: string): string {
  if (!path.isAbsolute(runtime)) throw new Error("Invalid workflow mailbox directory");
  const dir = trustedDirectory(runtime, "private");
  const project = readTrustedFileSync(path.join(dir.path, "project"), "owner-write", 32768).toString("utf8");
  if (!path.isAbsolute(project) || project.includes("\0")) throw new Error("Invalid workflow mailbox project");
  return projectRoot(project);
}

export function mailbox(thread = process.env.CODEX_THREAD_ID): string | undefined {
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  if (!runtime || !thread) return;
  try {
    return discoverLocal(mailboxEndpoint(runtime, thread, mailboxProject(runtime)));
  } catch { /* A closed or untrusted launcher has no mailbox. */ }
}

async function noticeRevision(dataDir: string, project: string, thread: string, runId: string, status: string): Promise<number | undefined> {
  if (!runPattern.test(runId) || !terminal.has(status)) return;
  const dir = path.resolve(runsDir(dataDir));
  if (process.platform !== "win32") trustedDirectory(dir, "owner-write");
  const held = status === "interrupted" && await isRunLockHeld(dir, runId);
  const file = path.join(dir, runId + ".json");
  const record: RunRecord = JSON.parse(readTrustedFileSync(file, "owner-write", 32 * 1024 * 1024).toString("utf8"));
  if (!record?.cwd || !path.isAbsolute(record.cwd) || record.runId !== runId ||
      record.workflowSession !== workflowSession(thread) || projectRoot(record.cwd) !== project) return;
  const saved = record.lastResume?.status ?? record.status;
  const revision = record.lastResume?.at ?? record.completedAt ?? record.startedAt;
  if (!Number.isFinite(revision)) return;
  if (saved === status ||
      (saved === "running" && status === "interrupted" && !held) ||
      (saved === "completed" && status === "partial" &&
        (record.failureCount || record.agentCalls?.some(a => a.state === "failed" || a.state === "skipped")))) {
    return revision;
  }
}

// Wake frames contain only the validated run ID and terminal state. The
// receiving client retrieves the result separately and verifies ownership again.
export async function wake(runId: string, status: string, thread = process.env.CODEX_THREAD_ID): Promise<boolean> {
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  if (!runtime || !thread || !runPattern.test(runId) || !terminal.has(status)) return false;
  try {
    const project = mailboxProject(runtime);
    const endpoint = mailboxEndpoint(runtime, thread, project);
    if (await noticeRevision(workflowDataDir(), project, thread, runId, status) === undefined) return false;
    return await exchangeLocal(endpoint, runId + " " + status, limits) === "ok";
  } catch {
    return false;
  }
}

/** Receiver for launchers that host their mailbox through the portable transport. */
export async function listenMailbox(
  runtime: string,
  thread: string,
  notify: (runId: string, status: string) => void,
  dataDir = workflowDataDir(),
): Promise<() => Promise<void>> {
  const project = mailboxProject(runtime);
  const endpoint = mailboxEndpoint(runtime, thread, project);
  const delivered = new Set<string>();
  return listenLocal(endpoint, limits, async (message) => {
    const [runId, status, extra] = message.split(" ");
    if (extra !== undefined || !runId || !status) return;
    const revision = await noticeRevision(dataDir, project, thread, runId, status);
    if (revision === undefined) return;
    const key = `${runId}:${revision}`;
    if (!delivered.has(key)) {
      notify(runId, status);
      delivered.add(key);
    }
    return "ok";
  });
}
