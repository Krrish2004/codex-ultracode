import { createHash } from "node:crypto";
import { open, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { isMissing, openTrustedFile, readTrustedFileSync, trustedDirectory, verifyPrivateFile } from "../ipc/permissions.js";
import { runsDir, workflowDataDir } from "../paths.js";
import { acquireRunLock } from "../run-lock.js";
import type { RunRecord } from "../run-store.js";
import { applyGitPatch, gitCheckoutLockDir, inspectGitCheckout, MAX_GIT_PATCH_BYTES } from "./git-stage.js";

export interface PatchInfo {
  path: string;
  approved: boolean;
  root: string;
  base: string;
  files: string[];
  bytes: number;
  sha256: string;
}

function validRunId(runId: string | undefined): runId is string {
  return !!runId && runId.length <= 180 && /^[A-Za-z0-9_]/.test(runId) && !/[^A-Za-z0-9_.-]/.test(runId) &&
    (process.platform !== "win32" || !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(runId));
}

function validPatchSize(size: unknown): size is number {
  return typeof size === "number" && Number.isInteger(size) && size > 0 && size <= MAX_GIT_PATCH_BYTES;
}

function digest(patch: Buffer): string {
  return createHash("sha256").update(patch).digest("hex");
}

function patchPath(dataDir: string, runId: string, create: boolean): string {
  const root = trustedDirectory(dataDir, "owner-write", create).path;
  const dir = trustedDirectory(path.join(root, "patches"), "private", create).path;
  return path.join(dir, `${runId}.patch`);
}

function runRecord(dataDir: string, runId: string): RunRecord | undefined {
  try {
    const dir = trustedDirectory(runsDir(dataDir), "owner-write").path;
    return JSON.parse(readTrustedFileSync(path.join(dir, runId + ".json"), "owner-write", 32 * 1024 * 1024).toString("utf8"));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export async function savePatch(
  dataDir: string,
  runId: string,
  root: string,
  base: string,
  patch: Buffer,
  files: string[],
  approved: boolean,
): Promise<PatchInfo> {
  if (!validRunId(runId)) throw new Error("Invalid implementation run ID");
  if (!validPatchSize(patch.length)) throw new Error("Patch is empty or exceeds the Git patch size limit");
  const canonicalRoot = await realpath(root);
  const file = patchPath(dataDir, runId, true);
  const input = Buffer.from(patch);
  const handle = await open(file, "wx", 0o600);
  try {
    try {
      await verifyPrivateFile(file, handle);
      await handle.writeFile(input);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
  return { path: file, approved, root: canonicalRoot, base, files: [...files], bytes: input.length, sha256: digest(input) };
}

function approvedPatch(record: RunRecord | undefined, runId: string): PatchInfo {
  if (!record || record.runId !== runId) throw new Error(`Run ${runId} was not found`);
  if (record.implementation !== true) throw new Error(`Run ${runId} was not started by the implement command`);
  if (record.status !== "completed") throw new Error(`Run ${runId} must be completed before its patch can be applied`);
  if (record.fakeAgent || record.agentCalls?.some((call) => call?.backend === "fake")) throw new Error(`Run ${runId} used fake agents`);
  if (record.failureCount || record.failures?.length) throw new Error(`Run ${runId} has failed agents`);
  const incomplete = record.agentCalls?.findIndex((call) => call?.state !== "completed" && call?.state !== "cached") ?? -1;
  if (incomplete >= 0) throw new Error(`Run ${runId} has an agent in state ${record.agentCalls?.[incomplete]?.state ?? "unknown"}`);
  const patch = (record.result as { patch?: Partial<PatchInfo> } | null | undefined)?.patch;
  if (patch?.approved !== true) throw new Error(`Run ${runId} has no approved patch`);
  if (typeof patch.path !== "string" || typeof patch.root !== "string" || !path.isAbsolute(patch.root) ||
      typeof patch.base !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(patch.base) ||
      !Array.isArray(patch.files) || !patch.files.length || patch.files.some((file) => typeof file !== "string" || !file) ||
      !validPatchSize(patch.bytes) || typeof patch.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(patch.sha256)) {
    throw new Error(`Run ${runId} has invalid patch metadata`);
  }
  return patch as PatchInfo;
}

async function readPatch(file: string, info: PatchInfo): Promise<Buffer> {
  const handle = await openTrustedFile(file, "private").catch((error: unknown) => {
    if (isMissing(error)) throw new Error("The saved patch file is missing", { cause: error });
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (stat.size !== info.bytes) throw new Error("Saved patch size does not match the run record");
    const input = Buffer.alloc(info.bytes + 1);
    let offset = 0;
    while (offset < input.length) {
      const { bytesRead } = await handle.read(input, offset, input.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.bytes) throw new Error("Saved patch size does not match the run record");
    const patch = input.subarray(0, offset);
    if (digest(patch) !== info.sha256) throw new Error("Saved patch digest does not match the run record");
    return patch;
  } finally {
    await handle.close();
  }
}

export async function applyCommand(runId: string | undefined, flags: { cwd?: string; json?: boolean }): Promise<number> {
  const reportError = (message: string, code: number): number => {
    if (flags.json) process.stdout.write(`${JSON.stringify({ runId, applied: false, error: message })}\n`);
    else process.stderr.write(`error: ${message}\n`);
    return code;
  };
  if (!validRunId(runId)) return reportError("`apply` requires a valid run ID", 2);
  try {
    const dataDir = workflowDataDir();
    const info = approvedPatch(runRecord(dataDir, runId), runId);
    const cwd = flags.cwd ?? process.cwd();
    const { root } = await inspectGitCheckout(cwd);
    if (root !== info.root) throw new Error("Current Git root differs from the run's Git root");
    const lock = await acquireRunLock(await gitCheckoutLockDir(root), "codex-workflow-apply");
    try {
      const file = patchPath(dataDir, runId, false);
      const patch = await readPatch(file, info);
      await applyGitPatch(cwd, info, patch);
    } finally {
      await lock.release();
    }
    if (flags.json) process.stdout.write(`${JSON.stringify({ runId, applied: true, root, base: info.base, files: info.files })}\n`);
    else process.stdout.write(`Applied patch from ${runId} to ${root} as unstaged changes.\n`);
    return 0;
  } catch (error) {
    return reportError(error instanceof Error ? error.message : String(error), 1);
  }
}
