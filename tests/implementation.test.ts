import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Implementation } from "../src/cli/implementation.js";
import { buildRunnerResolver, loadProviderConfig, runWorkflow, type WorkflowAgentCall } from "../src/index.js";

const exec = promisify(execFile);
const script = await readFile(new URL("../workflows/implement.js", import.meta.url), "utf8");
const { config } = await loadProviderConfig(fileURLToPath(new URL("../workflows/implement.config.mjs", import.meta.url)));

async function git(dir: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-C", dir, ...args])).stdout.trim();
}

type Handler = (dir: string, call: WorkflowAgentCall) => unknown | Promise<unknown>;

async function fixture(t: TestContext, handler: Handler, { check, maxAgents = 6, design = false }: {
  check?: string[];
  maxAgents?: number;
  design?: boolean;
} = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "implement-test-")));
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "implement-data-")));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });
  await git(root, "init", "-q");
  await writeFile(path.join(root, "a"), "base a\n");
  await writeFile(path.join(root, "b"), "base b\n");
  await git(root, "add", "-A");
  await git(root, "-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  const calls: { dir: string; call: WorkflowAgentCall }[] = [];
  const id = "scripted-implementation";
  const runnerAt = (dir: string) => buildRunnerResolver(config, {
    forProvider: () => ({
      async run(call, signal, onMeta) {
        calls.push({ dir, call });
        assert.ok(signal);
        onMeta?.({ backend: "scripted-test", sessionId: "test" });
        return handler(dir, call);
      },
    }),
  });
  const implementation = await Implementation.open(root, dataDir, id, check, runnerAt);
  const { resolveOptions } = runnerAt(root);
  assert.ok(resolveOptions);
  const resolve = Object.assign(implementation.resolve, { resolveOptions });
  async function run(signal?: AbortSignal) {
    try {
      const run = await runWorkflow(script, {
        args: { task: "Edit these test fixtures", maxAgents, design },
        runner: resolve,
        runId: id,
        maxAgents,
        concurrency: 3,
        agentMaxAttempts: 1,
        ...(signal ? { signal } : {}),
      });
      return await implementation.finish(run.result);
    } finally {
      await implementation.close();
    }
  }
  return { root, dataDir, calls, run };
}

const task = (id: string, ...files: string[]) => ({ id, instruction: "Edit the requested file.", files });
const approval = { approved: true, summary: "Verified fixture contents.", repairTask: null };

async function editFixture(dir: string, call: WorkflowAgentCall): Promise<unknown> {
  if (call.options.agentType === "implement:plan") return { tasks: [task("a", "a")] };
  if (call.options.agentType === "implement:review") return approval;
  await writeFile(path.join(dir, "a"), "new\n");
  return "Edited fixture.";
}

test("merges detached parallel writers, checks the merged checkout, and saves the reviewed patch", async (t) => {
  const check = [process.execPath, "-e", String.raw`const f = require("node:fs"); if (f.readFileSync("a", "utf8") !== "new a\n" || f.readFileSync("b", "utf8") !== "new b\n") process.exit(7)`];
  let secondWriterStarted!: () => void;
  let secondWriterRan = false;
  const secondWriter = new Promise<void>((resolve) => { secondWriterStarted = resolve; });
  const timer = setTimeout(secondWriterStarted, 3000);
  t.after(() => clearTimeout(timer));
  const { root, calls, run } = await fixture(t, async (dir, call) => {
    if (call.options.agentType === "implement:plan") return { tasks: [task("a", "a"), task("b", "b")] };
    if (call.options.agentType === "implement:review") {
      assert.equal(await readFile(path.join(dir, "a"), "utf8"), "new a\n");
      assert.equal(await readFile(path.join(dir, "b"), "utf8"), "new b\n");
      return approval;
    }
    const file = call.options.agentType?.split(":").at(-1);
    assert.ok(file === "a" || file === "b");
    assert.equal(await git(dir, "branch", "--show-current"), "");
    if (file === "a") {
      await secondWriter;
      assert.equal(secondWriterRan, true);
    } else {
      secondWriterRan = true;
      secondWriterStarted();
    }
    const other = file === "a" ? "b" : "a";
    assert.equal(await readFile(path.join(dir, other), "utf8"), `base ${other}\n`);
    await writeFile(path.join(dir, file), `new ${file}\n`);
    return "Edited fixture.";
  }, { check });
  const result = await run() as { patch: { path: string; approved: boolean; files: string[] }; check: { passed: boolean } };
  assert.deepEqual(result.patch.files, ["a", "b"]);
  assert.equal(result.patch.approved, true);
  assert.equal(result.check.passed, true);
  assert.match(await readFile(result.patch.path, "utf8"), /\+new a[\s\S]*\+new b/);
  assert.equal(new Set(calls.map(({dir}) => dir)).size, 4);
  assert.ok(calls.every(({dir}) => dir !== root));
  assert.deepEqual(calls.map(({call}) => call.options.model), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol"]);
  assert.equal(await git(root, "status", "--porcelain"), "");
  assert.equal((await git(root, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
});

test("rejects overlapping ownership and out-of-scope edits", async (t) => {
  const invalid = await fixture(t, () => ({ tasks: [task("a", "a"), task("b", "a/nested")] }));
  await assert.rejects(invalid.run(), /plan/i);
  assert.equal(invalid.calls.length, 1);
  const outOfScope = await fixture(t, async (dir, call) => {
    if (call.options.agentType === "implement:plan") return { tasks: [task("a", "a")] };
    await writeFile(path.join(dir, "b"), "outside file ownership\n");
    return "Done.";
  });
  await assert.rejects(outOfScope.run(), /implementation task.*failed/i);
  assert.equal(outOfScope.calls.length, 2);
  assert.equal(await git(outOfScope.root, "status", "--porcelain"), "");
});

test("repairs one reviewer rejection in a fresh scoped checkout and verifies again", async (t) => {
  let verdicts = 0;
  const { calls, run } = await fixture(t, async (dir, call) => {
    switch (call.options.agentType) {
      case "implement:plan": return { tasks: [task("a", "a")] };
      case "implement:write:a":
        await writeFile(path.join(dir, "a"), "first\n");
        return "First edit.";
      case "implement:review":
        if (verdicts++ === 0) return { approved: false, summary: "Change first to final.", repairTask: "a" };
        assert.equal(await readFile(path.join(dir, "a"), "utf8"), "final\n");
        return approval;
      case "implement:repair:a":
        assert.equal(await readFile(path.join(dir, "a"), "utf8"), "first\n");
        assert.match(call.prompt, /Change first to final/);
        await writeFile(path.join(dir, "a"), "final\n");
        return "Final edit.";
      default: throw new Error("Unexpected role");
    }
  }, { design: true });
  const result = await run() as { patch: { path: string } };
  assert.match(await readFile(result.patch.path, "utf8"), /\+final/);
  assert.equal(new Set(calls.map(({dir}) => dir)).size, 5);
  for (const { call } of calls) {
    const { phase, options } = call;
    assert.equal(options.model, phase === "Plan" ? "gpt-6.3-astra" : "gpt-6.2-sol", phase);
    assert.equal(options.effort, "medium", phase);
    const provider = config.providers[options.provider!]!;
    const writes = phase === "Implement" || phase === "Repair";
    assert.equal(provider.sandbox, writes ? "workspace-write" : "read-only", phase);
    assert.equal(provider.approval, "never", phase);
    assert.equal(provider.networkAccess, false, phase);
    assert.equal(provider.webSearch, false, phase);
    assert.equal(provider.mcp, false, phase);
  }
});

test("fails on a nonzero check or a rejection with no repair budget", async (t) => {
  for (const [check, verdict, error] of [
    [[process.execPath, "-e", "process.exit(9)"], approval, /check.*exit.*9/i],
    [undefined, { approved: false, summary: "Fix fixture.", repairTask: "a" }, /fix fixture.*budget/i],
  ] as const) {
    const { calls, run } = await fixture(t, async (dir, call) => {
      if (call.options.agentType === "implement:plan") return { tasks: [task("a", "a")] };
      if (call.options.agentType === "implement:review") return verdict;
      await writeFile(path.join(dir, "a"), "new\n");
      return "Edited fixture.";
    }, { ...(check ? { check: [...check] } : {}), maxAgents: 3 });
    await assert.rejects(run(), error);
    assert.equal(calls.length, 3);
  }
});

test("runs the check without inherited Git environment overrides", async (t) => {
  const check = [process.execPath, "-e", 'if (Object.keys(process.env).some((name) => /^GIT_/i.test(name))) process.exit(10)'];
  const { run } = await fixture(t, editFixture, { check });
  const prior = process.env.GIT_WORK_TREE;
  process.env.GIT_WORK_TREE = "/outside-the-integration-checkout";
  try {
    const result = await run() as { check: { passed: boolean } };
    assert.equal(result.check.passed, true);
  } finally {
    if (prior === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prior;
  }
});

test("aborting the check signals its child process and reaps the check before removing the worktree", {
  skip: process.platform === "win32",
}, async (t) => {
  const markerDir = await mkdtemp(path.join(tmpdir(), "implement-check-"));
  t.after(() => rm(markerDir, { recursive: true, force: true }));
  const ready = path.join(markerDir, "ready");
  const stopped = path.join(markerDir, "stopped");
  const grandchild = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      fs.writeFileSync(process.argv[2], process.cwd());
      process.exit(0);
    });
    fs.writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const checkMain = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", process.argv[1], process.argv[2], process.argv[3]],
      { stdio: "ignore" });
    process.on("SIGTERM", () => {});
    child.on("exit", (code) => process.exit(code ?? 1));
  `;
  const { run, root, calls } = await fixture(t, editFixture, {
    check: [process.execPath, "-e", checkMain, grandchild, ready, stopped],
  });
  const abort = new AbortController();
  const running = run(abort.signal);
  const rejected = assert.rejects(running, /abort/i);
  let pid: number | undefined;
  try {
    for (let attempt = 0; attempt < 200 && !pid; attempt++) {
      const contents = await readFile(ready, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (contents) pid = Number(contents);
      else await delay(25);
    }
    assert.ok(pid && pid > 0, "The test subprocess reported its PID");
    abort.abort();
    await rejected;
    const checkDir = await readFile(stopped, "utf8");
    assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
    await assert.rejects(readFile(path.join(checkDir, "a")), { code: "ENOENT" });
    assert.equal(calls.length, 2);
    assert.equal(await git(root, "status", "--porcelain"), "");
  } finally {
    abort.abort();
    await rejected;
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
});

test("plans more than three tasks and repairs until approved, within the agent budget", async (t) => {
  const ids = ["a", "b", "c", "d", "e"];
  let reviews = 0;
  const handler: Handler = async (dir, call) => {
    const role = call.options.agentType!;
    if (role === "implement:plan") return { tasks: ids.map((id) => task(id, `${id}.txt`)) };
    if (role === "implement:review") {
      reviews++;
      return reviews <= 2 ? { approved: false, summary: `Fix round ${reviews}.`, repairTask: "c" } : approval;
    }
    const id = role.split(":").at(-1)!;
    await writeFile(path.join(dir, `${id}.txt`), `${role} ${reviews}\n`);
    return "Edited.";
  };
  const { calls, run } = await fixture(t, handler, { maxAgents: 12 });
  const result = await run() as { patch: { files: string[] } };
  assert.equal(result.patch.files.length, 5);
  assert.equal(calls.length, 11, "one plan, five writers, three reviews and two repairs");

  reviews = -10;
  const never = await fixture(t, handler, { maxAgents: 20 });
  await assert.rejects(never.run(), /rejected.*Fix round/i);
  assert.equal(never.calls.length, 13, "repairs stop after three rounds");
});
