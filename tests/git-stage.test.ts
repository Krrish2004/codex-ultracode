import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { applyGitPatch, GitStage, gitCheckoutLockDir, inspectGitCheckout } from "../src/cli/git-stage.js";

const exec = promisify(execFile);
const windows = process.platform === "win32";

async function git(dir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", dir, ...args]);
  return stdout;
}

async function repo(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "git stage λ-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "stage@example.com");
  await git(dir, "config", "user.name", "Stage Test");
  await git(dir, "config", "commit.gpgsign", "false");
  await git(dir, "config", "core.autocrlf", "false");
  await writeFile(path.join(dir, "main"), "base\n");
  await writeFile(path.join(dir, "remove"), "old\n");
  await writeFile(path.join(dir, ".gitignore"), "ignored\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", "base");
  return dir;
}

test("open finds the root, requires HEAD and refuses staged, unstaged and untracked changes", async (t) => {
  const root = await repo(t);
  const nested = path.join(root, "nested");
  await mkdir(nested);
  const stage = await GitStage.open(nested);
  try {
    assert.equal(stage.root, root);
    assert.equal(stage.base, (await git(root, "rev-parse", "HEAD")).trim());
  } finally {
    await stage.close();
  }
  const file = path.join(root, "main");
  await writeFile(file, "dirty\n");
  await assert.rejects(GitStage.open(root), /clean/i);
  await git(root, "add", "main");
  await assert.rejects(GitStage.open(root), /clean/i);
  await git(root, "reset", "--hard", "HEAD");
  await writeFile(path.join(root, "new"), "untracked\n");
  await assert.rejects(GitStage.open(root), /clean/i);
  await git(nested, "init", "-q");
  await assert.rejects(GitStage.open(nested), /HEAD/i);
});

test("diff captures the complete working tree relative to the pinned commit without changing either index", async (t) => {
  const root = await repo(t);
  const stage = await GitStage.open(root);
  try {
    await git(root, "commit", "--allow-empty", "-qm", "advance root");
    const [source, destination] = await Promise.all([stage.checkout(), stage.checkout()]);
    assert.equal((await git(source, "rev-parse", "HEAD")).trim(), stage.base);
    assert.equal((await git(source, "branch", "--show-current")).trim(), "");
    await writeFile(path.join(source, "committed"), "committed change\n");
    await git(source, "add", "committed");
    await git(source, "commit", "-qm", "worker commit");
    await writeFile(path.join(source, "ignored"), "force-added\n");
    await git(source, "add", "-f", "ignored");
    await writeFile(path.join(source, "main"), "staged\n");
    await git(source, "add", "main");
    await writeFile(path.join(source, "main"), "working tree\n");
    await rm(path.join(source, "remove"));
    const name = windows ? "unicode λ file" : "tab\tnewline\nλ";
    const binary = Buffer.from([0, 8, 255, 0]);
    await writeFile(path.join(source, name), binary);
    const rootIndex = await readFile(path.join(root, ".git", "index"));
    const sourceIndexPath = path.resolve(source, (await git(source, "rev-parse", "--git-path", "index")).trim());
    const sourceIndex = await readFile(sourceIndexPath);
    const { patch, files } = await stage.diff(source);
    assert.deepEqual(files, ["committed", "ignored", "main", "remove", name]);
    assert.match(patch.toString(), /GIT binary patch/);
    await stage.merge(destination, patch);
    assert.equal(await readFile(path.join(destination, "main"), "utf8"), "working tree\n");
    assert.equal(await readFile(path.join(destination, "committed"), "utf8"), "committed change\n");
    assert.equal(await readFile(path.join(destination, "ignored"), "utf8"), "force-added\n");
    assert.deepEqual(await readFile(path.join(destination, name)), binary);
    await assert.rejects(lstat(path.join(destination, "remove")), { code: "ENOENT" });
    assert.deepEqual(await readFile(sourceIndexPath), sourceIndex);
    assert.deepEqual(await readFile(path.join(root, ".git", "index")), rootIndex);
    assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
  } finally {
    await stage.close();
  }
});

test("merge rejects conflicts without applying other hunks and close only removes owned worktrees", async (t) => {
  const root = await repo(t);
  const other = await GitStage.open(root);
  const stage = await GitStage.open(root);
  try {
    const foreign = await other.checkout();
    const source = await stage.checkout();
    const destination = await stage.checkout();
    await writeFile(path.join(source, "main"), "source\n");
    await writeFile(path.join(source, "second"), "must stay absent\n");
    await writeFile(path.join(destination, "main"), "destination\n");
    await git(destination, "add", "main");
    const { patch } = await stage.diff(source);
    await assert.rejects(stage.diff(foreign), /owned/i);
    await assert.rejects(stage.merge(root, patch), /owned/i);
    await assert.rejects(stage.merge(destination, patch), /patch/i);
    assert.equal(await readFile(path.join(destination, "main"), "utf8"), "destination\n");
    await assert.rejects(lstat(path.join(destination, "second")), { code: "ENOENT" });
    await git(source, "restore", "main");
    await stage.merge(destination, (await stage.diff(source)).patch);
    assert.equal(await readFile(path.join(destination, "main"), "utf8"), "destination\n");
    assert.equal(await readFile(path.join(destination, "second"), "utf8"), "must stay absent\n");
    await git(root, "worktree", "lock", source);
    await stage.close();
    await stage.close();
    await assert.rejects(stage.checkout(), /closed/i);
    await assert.rejects(lstat(source), { code: "ENOENT" });
    await assert.rejects(lstat(destination), { code: "ENOENT" });
    assert.ok((await lstat(foreign)).isDirectory());
    const worktrees = (await git(root, "worktree", "list", "--porcelain", "-z"))
      .split("\0").filter((entry) => entry.startsWith("worktree ")).map((entry) => path.normalize(entry.slice(9)));
    assert.ok(worktrees.includes(foreign));
    assert.ok(!worktrees.includes(source));
    assert.ok(!worktrees.includes(destination));
  } finally {
    await stage.close();
    await other.close();
  }
});

test("diff bounds uncompressed blob sizes and refuses to run clean filters", async (t) => {
  const root = await repo(t);
  await git(root, "config", "filter.integration-test.clean", "touch filter-ran; cat");
  const stage = await GitStage.open(root);
  try {
    const dir = await stage.checkout();
    const file = path.join(dir, "large");
    await writeFile(file, "");
    await truncate(file, 17 * 1024 * 1024);
    await assert.rejects(stage.diff(dir), /stage limit/i);
    await rm(file);
    await writeFile(path.join(dir, ".gitattributes"), "main filter=integration-test\n");
    await writeFile(path.join(dir, "main"), "changed\n");
    await assert.rejects(stage.diff(dir), /clean filter/i);
    await assert.rejects(lstat(path.join(dir, "filter-ran")), { code: "ENOENT" });
  } finally {
    await stage.close();
  }
});

test("diff rejects symlinks and embedded repositories, and merge rejects a symlink patch", async (t) => {
  const root = await repo(t);
  const stage = await GitStage.open(root);
  try {
    const source = await stage.checkout();
    const destination = await stage.checkout();
    const link = path.join(source, "link");
    const created = await symlink("main", link, "file").then(() => true, (error: NodeJS.ErrnoException) => {
      if (windows && (error.code === "EPERM" || error.code === "EACCES")) return false;
      throw error;
    });
    if (created) {
      await git(source, "config", "core.symlinks", "true");
      await assert.rejects(stage.diff(source), /symlink/i);
      await rm(link);
    }
    const patch = Buffer.from("diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+main\n");
    await assert.rejects(stage.merge(destination, patch), /symlink/i);
    await assert.rejects(lstat(path.join(destination, "link")), { code: "ENOENT" });
    const embedded = path.join(source, "embedded");
    await mkdir(embedded);
    await git(embedded, "init", "-q");
    await git(embedded, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
    await assert.rejects(stage.diff(source), /submodule/i);
  } finally {
    await stage.close();
  }
});

async function findGitBinary(): Promise<string> {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.resolve(windows ? dir.replace(/^"(.*)"$/, "$1") : dir, windows ? "git.exe" : "git");
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  throw new Error("Git is required for staging tests");
}

function setEnvironment(t: TestContext, values: Record<string, string | undefined>): void {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  function set(env: Record<string, string | undefined>): void {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  set(values);
  t.after(() => set(previous));
}

test("private Git handles inspection, worktrees and patch application with no Git on PATH", async (t) => {
  const root = await repo(t);
  const executable = await findGitBinary();
  const helpers = path.normalize((await exec(executable, ["--exec-path"])).stdout.replace(/\r?\n$/, ""));
  const isolated = await mkdtemp(path.join(tmpdir(), "git runtime λ-"));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  const emptyPath = path.join(isolated, "empty PATH");
  await mkdir(emptyPath);
  let privateGit = executable;
  let privateHelpers = helpers;
  if (!windows) {
    privateGit = path.join(isolated, "private git");
    privateHelpers = path.join(isolated, "private helpers");
    await symlink(helpers, privateHelpers, "dir");
    await writeFile(privateGit, [
      "#!/bin/sh",
      '[ "$GIT_EXEC_PATH" = "$CODEX_WORKFLOW_GIT_EXEC_PATH" ] || exit 90',
      '[ -z "${GIT_CONFIG_COUNT+x}" ] || exit 91',
      'exec "$STAGE_TEST_GIT" "$@"',
      "",
    ].join("\n"), { mode: 0o700 });
  }
  setEnvironment(t, {
    PATH: emptyPath,
    CODEX_WORKFLOW_GIT_PATH: privateGit,
    CODEX_WORKFLOW_GIT_EXEC_PATH: privateHelpers,
    STAGE_TEST_GIT: executable,
    GIT_EXEC_PATH: emptyPath,
    GIT_CONFIG_COUNT: "1",
  });
  const stage = await GitStage.open(root);
  try {
    assert.deepEqual(await inspectGitCheckout(root), { root, base: stage.base });
    assert.equal(await gitCheckoutLockDir(root), await realpath(path.join(root, ".git")));
    const source = await stage.checkout();
    const destination = await stage.checkout();
    const sourcePath = windows ? source.replaceAll("\\", "/") : source;
    const file = windows ? "word λ/file name" : "word λ/file \\ name:part";
    await mkdir(path.join(source, "word λ"));
    await writeFile(path.join(source, file), "private Git\n");
    const { patch, files } = await stage.diff(sourcePath);
    assert.deepEqual(files, [file]);
    await stage.merge(destination, patch);
    assert.equal(await readFile(path.join(destination, file), "utf8"), "private Git\n");
    const expectedRoot = windows ? root.replaceAll("\\", "/") : root;
    await applyGitPatch(root, { root: expectedRoot, base: stage.base, files }, patch);
    assert.equal(await readFile(path.join(root, file), "utf8"), "private Git\n");
    await stage.close();
    await assert.rejects(lstat(source), { code: "ENOENT" });
    await assert.rejects(lstat(destination), { code: "ENOENT" });
  } finally {
    await stage.close();
  }
});

test("configured Git fails clearly with a missing helper directory or executable", async (t) => {
  const root = await repo(t);
  const executable = await findGitBinary();
  setEnvironment(t, {
    CODEX_WORKFLOW_GIT_PATH: executable,
    CODEX_WORKFLOW_GIT_EXEC_PATH: undefined,
  });
  await assert.rejects(inspectGitCheckout(root), /Private Git requires absolute/);
  process.env.CODEX_WORKFLOW_GIT_EXEC_PATH = path.join(root, "missing helpers");
  await assert.rejects(GitStage.open(root), /Private Git runtime is incomplete/);
  process.env.CODEX_WORKFLOW_GIT_PATH = path.join(root, "missing Git");
  process.env.CODEX_WORKFLOW_GIT_EXEC_PATH = root;
  await assert.rejects(gitCheckoutLockDir(root), /Private Git runtime is incomplete/);
});

test("patch handling rejects traversal and Windows path aliases before writing", async (t) => {
  const root = await repo(t);
  const stage = await GitStage.open(root);
  try {
    const dir = await stage.checkout();
    const files = ["../outside"];
    if (windows) files.push("folder\\..\\outside", "main:stream", "NUL.txt", "main.");
    for (const file of files) {
      const patch = Buffer.from([
        `diff --git ${JSON.stringify(`a/${file}`)} ${JSON.stringify(`b/${file}`)}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ ${JSON.stringify(`b/${file}`)}`,
        "@@ -0,0 +1 @@",
        "+unsafe",
        "",
      ].join("\n"));
      await assert.rejects(stage.merge(dir, patch), /patch path|invalid path|unsafe/i);
      await assert.rejects(applyGitPatch(root, { root, base: stage.base, files: [file] }, patch), /patch path|invalid path|unsafe/i);
    }
    assert.deepEqual(await stage.diff(dir), { patch: Buffer.alloc(0), files: [] });
    assert.equal(await readFile(path.join(root, "main"), "utf8"), "base\n");
  } finally {
    await stage.close();
  }
});

test("Windows merge rejects paths through a worktree junction", { skip: !windows }, async (t) => {
  const root = await repo(t);
  const stage = await GitStage.open(root);
  try {
    const dir = await stage.checkout();
    const junction = path.join(dir, "junction");
    await symlink(root, junction, "junction");
    try {
      const patch = Buffer.from([
        "diff --git a/junction/new b/junction/new",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/junction/new",
        "@@ -0,0 +1 @@",
        "+outside",
        "",
      ].join("\n"));
      await assert.rejects(stage.merge(dir, patch), /junction/i);
      await assert.rejects(lstat(path.join(root, "new")), { code: "ENOENT" });
    } finally {
      await rm(junction);
    }
  } finally {
    await stage.close();
  }
});

test("close preserves a replacement directory and can retry cleanup when ownership is restored", async (t) => {
  const root = await repo(t);
  const stage = await GitStage.open(root);
  try {
    const dir = await stage.checkout();
    const relocated = dir + "-relocated";
    await rename(dir, relocated);
    await mkdir(dir);
    const marker = path.join(dir, "keep");
    try {
      await writeFile(marker, "replacement\n");
      await assert.rejects(stage.close(), /Failed to remove owned Git worktrees/);
      assert.equal(await readFile(marker, "utf8"), "replacement\n");
    } finally {
      await rm(dir, { recursive: true });
      await rename(relocated, dir);
    }
    await stage.close();
    await assert.rejects(lstat(dir), { code: "ENOENT" });
  } finally {
    await stage.close();
  }
});

test("internal operations ignore inherited Git path overrides and suppress checkout hooks", async (t) => {
  const root = await repo(t);
  const decoy = await repo(t);
  const hook = path.join(root, ".git", "hooks", "post-checkout");
  await writeFile(hook, "#!/bin/sh\nprintf hook > hook-ran\n", { mode: 0o755 });
  const overrides = {
    GIT_DIR: path.join(decoy, ".git"),
    GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: path.join(decoy, ".git", "index"),
    GIT_OBJECT_DIRECTORY: path.join(decoy, ".git", "objects"),
  };
  const original = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    const stage = await GitStage.open(root);
    try {
      assert.equal(stage.root, root);
      const dir = await stage.checkout();
      await assert.rejects(lstat(path.join(dir, "hook-ran")), { code: "ENOENT" });
      assert.deepEqual(await stage.diff(dir), { patch: Buffer.alloc(0), files: [] });
    } finally {
      await stage.close();
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
