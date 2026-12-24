import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rm, rmdir } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";

export const MAX_GIT_PATCH_BYTES = 16 * 1024 * 1024;
const MAX_BYTES = MAX_GIT_PATCH_BYTES;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface GitOptions {
  config?: string[];
  index?: string;
  input?: Buffer;
}

function git(dir: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  if (options.index !== undefined) env.GIT_INDEX_FILE = options.index;
  const argv = [
    "-C", dir, "--no-pager",
    "-c", `core.hooksPath=${devNull}`,
    "-c", "core.fsmonitor=false",
    "-c", "core.splitIndex=false",
    "-c", "core.sparseCheckout=false",
    "-c", "submodule.recurse=false",
    "-c", "apply.ignoreWhitespace=no",
    ...(options.config ?? []),
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = execFile("git", argv, { encoding: "buffer", env, maxBuffer: MAX_BYTES }, (error, stdout, stderr) => {
      if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new Error(`Git ${args[0]} output exceeds the ${MAX_BYTES}-byte stage limit`, { cause: error }));
      } else if (error) {
        const reason = stderr.subarray(0, 2048).toString().trim() || error.message;
        reject(new Error(`Git ${args[0]} failed: ${reason}`, { cause: error }));
      } else {
        resolve(stdout);
      }
    });
    child.stdin!.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error);
    });
    child.stdin!.end(options.input);
  });
}

function nulRecords(output: Buffer): string[] {
  if (output.length === 0) return [];
  if (output.at(-1) !== 0) throw new Error("Git returned an incomplete NUL-delimited record");
  return utf8.decode(output.subarray(0, -1)).split("\0");
}

function gitLine(output: Buffer): string {
  if (output.at(-1) !== 10) throw new Error("Git returned an incomplete line");
  return utf8.decode(output.subarray(0, -1));
}

function checkMode(mode: string): void {
  if (mode === "120000") throw new Error("Git stage does not support symlinks");
  if (mode === "160000") throw new Error("Git stage does not support submodules or embedded repositories");
  if (mode !== "100644" && mode !== "100755" && mode !== "000000") {
    throw new Error(`Git stage does not support file mode ${mode}`);
  }
}

async function disableFilters(dir: string): Promise<string[]> {
  const config = nulRecords(await git(dir, ["config", "--null", "--list"]));
  const filters = new Set<string>();
  for (const entry of config) {
    const match = /^(filter\..+)\.(?:clean|smudge|process)\n[\s\S]+$/i.exec(entry);
    if (match) filters.add(match[1]!);
  }
  // An active external filter must fail instead of executing or substituting unfiltered data.
  return [...filters].flatMap((filter) => [
    "-c", `${filter}.clean=`, "-c", `${filter}.smudge=`, "-c", `${filter}.process=`, "-c", `${filter}.required=true`,
  ]);
}

async function checkPatchSize(dir: string, index: string, base: string): Promise<void> {
  const records = nulRecords(await git(dir, [
    "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff",
    "--ignore-submodules=none", "-z", base, "--",
  ], { index }));
  const objects: string[] = [];
  for (let i = 0; i < records.length; i += 2) {
    const header = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/.exec(records[i]!);
    if (!header || records[i + 1] === undefined) throw new Error("Git returned an invalid diff record");
    checkMode(header[1]!);
    checkMode(header[2]!);
    for (const object of [header[3]!, header[4]!]) {
      if (!/^0+$/.test(object)) objects.push(object);
    }
  }
  if (objects.length === 0) return;
  const sizes = gitLine(await git(dir, ["cat-file", "--batch-check=%(objecttype) %(objectsize)"], {
    input: Buffer.from(`${objects.join("\n")}\n`),
  })).split("\n");
  let total = 0;
  if (sizes.length !== objects.length) throw new Error("Git returned incomplete blob sizes");
  for (const size of sizes) {
    const blob = /^blob (\d+)$/.exec(size);
    if (!blob) throw new Error("Git returned an invalid blob size");
    total += Number(blob[1]);
    if (total > MAX_BYTES) throw new Error(`Git diff exceeds the ${MAX_BYTES}-byte stage limit`);
  }
}

interface GitCheckout {
  root: string;
  base: string;
}

export async function inspectGitCheckout(cwd: string): Promise<GitCheckout> {
  const root = await realpath(gitLine(await git(cwd, ["rev-parse", "--show-toplevel"])));
  const revision = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).catch((cause: unknown) => {
    throw new Error("Git checkout requires HEAD to point to a commit", { cause });
  });
  const base = gitLine(revision);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error("Git returned an invalid HEAD SHA");
  return { root, base };
}

export async function gitCheckoutLockDir(root: string): Promise<string> {
  return realpath(gitLine(await git(root, ["rev-parse", "--absolute-git-dir"])));
}

async function gitConfigForCleanCheckout(root: string, base: string): Promise<string[]> {
  const tree = nulRecords(await git(root, ["ls-tree", "-r", "-z", base]));
  for (const entry of tree) checkMode(entry.slice(0, 6));
  const flags = nulRecords(await git(root, ["ls-files", "-v", "-z"]));
  const staged = await git(root, ["diff", "--cached", "--name-only", "--no-ext-diff", "--ignore-submodules=none", "-z", base, "--"]);
  const dirty = "Git requires a clean checkout with all tracked files visible";
  if (staged.length || flags.some((entry) => /^[a-zS] /.test(entry))) throw new Error(dirty);
  const config = await disableFilters(root);
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], { config });
  if (status.length) throw new Error(dirty);
  return config;
}

async function checkPatchPaths(root: string, input: Buffer, expected: string[]): Promise<void> {
  const records = nulRecords(await git(root, ["apply", "--numstat", "-z", "-"], { input }));
  const files = records.map((record) => {
    const file = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/.exec(record)?.[1];
    if (!file || path.isAbsolute(file) || file.split("/").some((part) => part === "." || part === "..")) {
      throw new Error("Git returned an invalid patch path");
    }
    return file;
  });
  if (files.length !== expected.length || files.some((file, index) => file !== expected[index])) {
    throw new Error("Saved patch files do not match the run record");
  }
  for (const file of files) {
    const stat = await lstat(path.join(root, file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return undefined;
    });
    if (!stat?.isDirectory()) continue;
    // Git's patch check permits replacing directories, including ones with ignored entries.
    const untracked = await git(root, ["--literal-pathspecs", "ls-files", "--others", "--directory", "-z", "--", file]);
    if (untracked.length) throw new Error(`Patch path ${JSON.stringify(file)} would replace an untracked or ignored directory entry`);
  }
}

export async function applyGitPatch(cwd: string, expected: GitCheckout & { files: string[] }, input: Buffer): Promise<void> {
  const { root, base } = await inspectGitCheckout(cwd);
  if (root !== expected.root) throw new Error("Current Git root differs from the run's Git root");
  if (base !== expected.base) throw new Error("Current Git HEAD differs from the run's base commit");
  const config = await gitConfigForCleanCheckout(root, base);
  const args = ["--binary", "--whitespace=nowarn", "-"];
  await git(root, ["apply", "--check", ...args], { input, config });
  await checkPatchPaths(root, input, expected.files);
  await git(root, ["apply", ...args], { input, config });
}

interface OwnedWorktree {
  device: number;
  inode: number;
  gitDir?: string;
}

export class GitStage {
  private readonly worktrees = new Map<string, OwnedWorktree>();
  private pending: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    readonly root: string,
    readonly base: string,
    private readonly directory: string,
  ) {}

  static async open(cwd: string): Promise<GitStage> {
    const { root, base } = await inspectGitCheckout(cwd);
    await gitConfigForCleanCheckout(root, base);
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "codex-git-stage-")));
    return new GitStage(root, base, directory);
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Git stage is closed"));
    return this.enqueue(operation);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async checkout(): Promise<string> {
    return this.run(async () => {
      const dir = await mkdtemp(path.join(this.directory, "worktree-"));
      const identity = await lstat(dir);
      const owned = { device: identity.dev, inode: identity.ino };
      this.worktrees.set(dir, owned);
      try {
        await git(this.root, ["worktree", "add", "--no-checkout", "--detach", "--quiet", dir, this.base]);
        const gitDir = gitLine(await git(dir, ["rev-parse", "--absolute-git-dir"]));
        this.worktrees.set(dir, { ...owned, gitDir });
        await this.ownedDirectory(dir);
        const config = await disableFilters(dir);
        await git(dir, ["reset", "--hard", this.base], { config });
      } catch (error) {
        try {
          await this.removeCheckout(dir, owned);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Failed to create and clean up a Git worktree");
        }
        throw error;
      }
      return dir;
    });
  }

  private async verifyDirectory(dir: string, owned: OwnedWorktree): Promise<boolean> {
    const current = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!current) return false;
    if (!current.isDirectory() || current.dev !== owned.device || current.ino !== owned.inode || await realpath(dir) !== dir) {
      throw new Error("Owned Git worktree directory was replaced");
    }
    return true;
  }

  private async ownedDirectory(dir: string): Promise<string> {
    const resolved = path.resolve(dir);
    const owned = this.worktrees.get(resolved);
    if (!owned || !await this.verifyDirectory(resolved, owned)) throw new Error("Git worktree is not owned by this stage");
    const gitDir = gitLine(await git(resolved, ["rev-parse", "--absolute-git-dir"]));
    const topLevel = gitLine(await git(resolved, ["rev-parse", "--show-toplevel"]));
    if (gitDir !== owned.gitDir || topLevel !== resolved) throw new Error("Owned Git worktree metadata changed");
    return resolved;
  }

  private async withIndex<T>(dir: string, use: (index: string) => Promise<T>): Promise<T> {
    const entries = await git(dir, ["ls-files", "--stage", "-z"]);
    for (const entry of nulRecords(entries)) {
      checkMode(entry.slice(0, 6));
      if (!/^\d{6} [0-9a-f]+ 0\t/.test(entry)) throw new Error("Git worktree has unmerged index entries");
    }
    const scratch = await mkdtemp(path.join(this.directory, "index-"));
    const index = path.join(scratch, "index");
    try {
      // Recreate only the entries, so stat caches and assume-unchanged flags cannot hide edits.
      await git(dir, ["read-tree", "--empty"], { index });
      await git(dir, ["update-index", "-z", "--index-info"], { index, input: entries });
      return await use(index);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async diff(dir: string): Promise<{ patch: Buffer; files: string[] }> {
    return this.run(async () => {
      const owned = await this.ownedDirectory(dir);
      const config = await disableFilters(owned);
      return this.withIndex(owned, async (index) => {
        await git(owned, ["add", "-A", "--"], { index, config });
        await checkPatchSize(owned, index, this.base);
        const args = [
          "diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-relative",
          "--no-color", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/",
        ];
        const patch = await git(owned, [...args, "--binary", "--full-index", this.base, "--"], { index });
        const files = nulRecords(await git(owned, [...args, "--name-only", "-z", this.base, "--"], { index }));
        return { patch, files };
      });
    });
  }

  async merge(dir: string, patch: Buffer): Promise<void> {
    if (patch.length > MAX_BYTES) throw new Error(`Git patch exceeds the ${MAX_BYTES}-byte stage limit`);
    const input = Buffer.from(patch);
    return this.run(async () => {
      const owned = await this.ownedDirectory(dir);
      if (input.length === 0) return;
      const config = await disableFilters(owned);
      await this.withIndex(owned, async (index) => {
        await git(owned, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { index, input });
        await checkPatchSize(owned, index, this.base);
      });
      await git(owned, ["apply", "--index", "--binary", "--whitespace=nowarn", "-"], { input, config });
    });
  }

  private async isRegistered(dir: string): Promise<boolean> {
    const entries = nulRecords(await git(this.root, ["worktree", "list", "--porcelain", "-z"]));
    return entries.includes(`worktree ${dir}`);
  }

  private async removeCheckout(dir: string, owned: OwnedWorktree): Promise<void> {
    const exists = await this.verifyDirectory(dir, owned);
    if (await this.isRegistered(dir)) await git(this.root, ["worktree", "remove", "--force", "--force", dir]);
    else if (exists) await rm(dir, { recursive: true });
    this.worktrees.delete(dir);
  }

  async close(): Promise<void> {
    this.closed = true;
    return this.enqueue(async () => {
      const errors: unknown[] = [];
      for (const [dir, owned] of this.worktrees) {
        try {
          await this.removeCheckout(dir, owned);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Failed to remove owned Git worktrees");
      // Registered worktrees are removed through Git. Refuse to delete unexpected contents.
      await rmdir(this.directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    });
  }
}
