import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { GitStage } from "../src/cli/git-stage.js";
import { applyCommand, savePatch } from "../src/cli/patch.js";
import { FileRunStore, type RunRecord } from "../src/run-store.js";
import { runsDir } from "../src/paths.js";

const exec = promisify(execFile);
const runId = "wf_apply-test";

async function git(dir: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-C", dir, ...args])).stdout;
}

async function init(dir: string): Promise<void> {
  await git(dir, "init", "-q");
  await writeFile(path.join(dir, "main"), "base\n");
  await writeFile(path.join(dir, ".gitignore"), "ignored\n");
  await git(dir, "add", "-A");
  await git(dir, "-c", "user.name=Patch Test", "-c", "user.email=patch@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
}

async function fixture(t: TestContext, ignored = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "git-patch-root-")));
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "git-patch-data-")));
  const previousHome = process.env.CODEX_WORKFLOW_HOME;
  process.env.CODEX_WORKFLOW_HOME = dataDir;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.CODEX_WORKFLOW_HOME;
    else process.env.CODEX_WORKFLOW_HOME = previousHome;
    await Promise.all([root, dataDir].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  await init(root);
  const stage = await GitStage.open(root);
  let patchInfo;
  let newPath;
  try {
    const checkout = await stage.checkout();
    newPath = ignored ? "ignored" : process.platform === "win32" ? "bïnary file" : "bïnary\tfile";
    await writeFile(path.join(checkout, "main"), "updated\n");
    await writeFile(path.join(checkout, newPath), Buffer.from([0, 10, 254, 0]));
    if (ignored) await git(checkout, "add", "-f", "ignored");
    const { patch, files } = await stage.diff(checkout);
    patchInfo = await savePatch(dataDir, runId, root, stage.base, patch, files, true);
  } finally {
    await stage.close();
  }
  const store = new FileRunStore(runsDir(dataDir));
  const record: RunRecord = {
    runId,
    name: "implement",
    source: "scriptPath",
    status: "completed",
    startedAt: Date.now(),
    implementation: true,
    agentCalls: [{ index: 1, key: "review", label: "Review", state: "completed" }],
    result: { patch: patchInfo },
  };
  await store.save(record);
  return { root, dataDir, patchInfo, newPath, store, record };
}

async function apply(t: TestContext, cwd: string, id: string | undefined = runId) {
  const stdout = t.mock.method(process.stdout, "write", () => true);
  try {
    const code = await applyCommand(id, { cwd, json: true });
    const output = stdout.mock.calls.map((call) => call.arguments[0]).join("");
    return { code, output: JSON.parse(output) as { applied: boolean; error?: string } };
  } finally {
    stdout.mock.restore();
  }
}

test("apply uses the approved patch and leaves the Git index byte-for-byte unchanged", async (t) => {
  const { root, patchInfo, newPath } = await fixture(t);
  const index = path.join(root, ".git", "index");
  const before = await readFile(index);
  const contents = await readFile(patchInfo.path);
  assert.equal(patchInfo.bytes, contents.length);
  assert.equal(patchInfo.sha256, createHash("sha256").update(contents).digest("hex"));
  if (process.platform !== "win32") {
    assert.equal((await lstat(patchInfo.path)).mode & 0o777, 0o600);
    assert.equal((await lstat(path.dirname(patchInfo.path))).mode & 0o777, 0o700);
  }
  assert.deepEqual(patchInfo.files, [newPath, "main"]);
  const result = await apply(t, root);
  assert.equal(result.code, 0);
  assert.equal(result.output.applied, true);
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "updated\n");
  assert.deepEqual(await readFile(path.join(root, newPath)), Buffer.from([0, 10, 254, 0]));
  assert.deepEqual(await readFile(index), before);
  assert.equal(await git(root, "diff", "--cached", "--name-only"), "");
  assert.match((await apply(t, root)).output.error!, /clean/i);
});

test("apply refuses unauthorized or unhealthy runs, an unsafe run ID, and a mismatched repository", async (t) => {
  const { root, patchInfo, store, record } = await fixture(t);
  for (const [change, message] of [
    [{ implementation: false }, /implement/i],
    [{ status: "failed" }, /completed/i],
    [{ fakeAgent: true }, /fake/i],
    [{ agentCalls: [{ ...record.agentCalls![0]!, state: "failed" }] }, /failed/i],
    [{ agentCalls: [{ ...record.agentCalls![0]!, state: "skipped" }] }, /skipped/i],
    [{ result: { patch: { ...patchInfo, approved: false } } }, /approved/i],
  ] as const) {
    await store.save({ ...record, ...change } as RunRecord);
    const result = await apply(t, root);
    assert.equal(result.code, 1);
    assert.match(result.output.error!, message);
  }
  await store.save(record);
  assert.equal((await apply(t, root, "../wf_apply-test")).code, 2);
  const other = await mkdtemp(path.join(tmpdir(), "git-patch-other-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await init(other);
  assert.match((await apply(t, other)).output.error!, /root/i);
  await git(root, "-c", "user.name=Patch Test", "-c", "user.email=patch@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new HEAD");
  assert.match((await apply(t, root)).output.error!, /base|HEAD/i);
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
});

test("apply refuses dirty files and ignored path collisions without applying other hunks", async (t) => {
  const { root } = await fixture(t, true);
  await writeFile(path.join(root, "main"), "local work\n");
  assert.match((await apply(t, root)).output.error!, /clean/i);
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "local work\n");
  await git(root, "restore", "main");
  await writeFile(path.join(root, "ignored"), "local ignored work\n");
  const result = await apply(t, root);
  assert.equal(result.code, 1);
  assert.match(result.output.error!, /ignored|exists/i);
  assert.equal(await readFile(path.join(root, "ignored"), "utf8"), "local ignored work\n");
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
  await rm(path.join(root, "ignored"));
  await mkdir(path.join(root, "ignored"));
  assert.match((await apply(t, root)).output.error!, /ignored|exists/i);
  assert.ok((await lstat(path.join(root, "ignored"))).isDirectory());
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
});

test("apply refuses a modified patch or patch location replaced by a symlink", async (t) => {
  const { root, dataDir, patchInfo } = await fixture(t);
  const saved = await readFile(patchInfo.path);
  const tampered = Buffer.from(saved);
  tampered[0] = 0;
  await writeFile(patchInfo.path, tampered);
  assert.match((await apply(t, root)).output.error!, /digest|checksum/i);
  const replacement = path.join(dataDir, "original.patch");
  await rename(patchInfo.path, replacement);
  await writeFile(replacement, saved);
  if (process.platform !== "win32") {
    await symlink(replacement, patchInfo.path);
    assert.match((await apply(t, root)).output.error!, /symlink|symbolic|loop/i);
  }
  const patches = path.dirname(patchInfo.path);
  await rename(patches, path.join(dataDir, "relocated"));
  await symlink(path.join(dataDir, "relocated"), patches, process.platform === "win32" ? "junction" : "dir");
  assert.match((await apply(t, root)).output.error!, /private|symlink/i);
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
});

test("saving is exclusive and apply rejects a private patch with another hard link", async (t) => {
  const { root, dataDir, patchInfo } = await fixture(t);
  const contents = await readFile(patchInfo.path);
  await assert.rejects(
    savePatch(dataDir, runId, root, patchInfo.base, contents, patchInfo.files, true),
    { code: "EEXIST" },
  );
  assert.deepEqual(await readFile(patchInfo.path), contents);
  await link(patchInfo.path, path.join(path.dirname(patchInfo.path), "other.patch"));
  const result = await apply(t, root);
  assert.equal(result.code, 1);
  assert.match(result.output.error!, /private|trusted/i);
  assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
});
