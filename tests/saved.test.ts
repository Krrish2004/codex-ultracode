import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { listCommand } from "../src/cli/commands.js";
import { saveCommand } from "../src/cli/saved.js";
import { defaultWorkflowDirs } from "../src/controller.js";
import { parseWorkflowScript } from "../src/parser.js";
import { runsDir } from "../src/paths.js";
import { FileRunStore } from "../src/run-store.js";
import { persistWorkflowScript, WorkflowRegistry } from "../src/workflow-tool.js";

const runId = "wf_save-test";
const snapshot = `// Snapshot header\r\nexport const meta = ({\r\n  name: 'ignored duplicate',\r\n  'na\\u006de': (/* keep */ \`original\` as const),\r\n  description: 'original',\r\n  phases: [{ title: 'Run' }],\r\n} as const);\r\nphase('Run');\r\nthrow new Error('save executed the workflow');\r\nreturn args.task + 'original';\r\n`;

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "cw-saved-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const dir = runsDir(dataDir);
  await Promise.all([mkdir(cwd), mkdir(home), mkdir(dir, { recursive: true })]);
  for (const [key, value] of Object.entries({ CODEX_WORKFLOW_HOME: dataDir, HOME: home, USERPROFILE: home })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return { root, cwd, home, dir };
}

test("save publishes the exact persisted body under a new registry name", async (t) => {
  const { cwd, home, dir, root } = await setup(t);
  const editedFile = path.join(root, "edited.js");
  await writeFile(editedFile, snapshot.replace("return args.task", "return 'edited'"));
  await persistWorkflowScript(snapshot, runId, dir, editedFile);
  await new FileRunStore(dir).save({
    runId, name: "original", status: "completed", source: "scriptPath", scriptPath: editedFile,
    startedAt: 1, args: { task: "prior task" }, runner: { configPath: "private-provider-config" },
  });
  const output: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => { output.push(chunk); return true; });
  assert.equal(await saveCommand(runId, "again-v1", { cwd, json: true }), 0);
  const destination = path.join(cwd, ".claude", "workflows", "again-v1.js");
  assert.deepEqual(JSON.parse(output.join("")), { runId, name: "again-v1", path: destination, source: "project" });
  const saved = snapshot.replace("`original`", '"again-v1"');
  assert.equal(await readFile(destination, "utf8"), saved);
  assert.equal(await readFile(path.join(dir, `${runId}.workflow.js`), "utf8"), snapshot);
  const found = await new WorkflowRegistry(defaultWorkflowDirs(cwd, home)).resolve("again-v1");
  assert.ok(found);
  assert.equal(found.script, saved);
  assert.equal(parseWorkflowScript(found.script).body, parseWorkflowScript(snapshot).body);

  output.length = 0;
  assert.equal(await listCommand({ cwd, json: true }), 0);
  assert.deepEqual(JSON.parse(output.join("")).map((entry: { name: string; source: string }) => [entry.name, entry.source]), [
    ["again-v1", "project"],
  ]);

  assert.equal(await saveCommand(runId, "user-copy", { cwd, user: true }), 0);
  const userCopy = await new WorkflowRegistry(defaultWorkflowDirs(cwd, home)).resolve("user-copy");
  assert.equal(userCopy?.source, "user");
  assert.equal(userCopy?.path, path.join(home, ".claude", "workflows", "user-copy.js"));
  assert.equal(await saveCommand(runId, "original", { cwd }), 0);
  assert.equal(await readFile(path.join(path.dirname(destination), "original.js"), "utf8"), snapshot);
});

test("save rejects unsafe arguments and never falls back to a record's source path", async (t) => {
  const { cwd, dir, root } = await setup(t);
  t.mock.method(process.stderr, "write", () => true);
  const unsafe = [undefined, "", ".", "..", "../escape", "a/b", "a\\b", "/tmp/escape", "a\u0000b", "foo\n", "C:escape"];
  for (const input of unsafe) {
    assert.equal(await saveCommand(input, "valid", { cwd }), 2, JSON.stringify(input));
    assert.equal(await saveCommand(runId, input, { cwd }), 2, JSON.stringify(input));
  }
  assert.equal(await saveCommand(runId, "looks-like-a-file.ts", { cwd }), 2);
  const external = path.join(root, "external.js");
  await writeFile(external, snapshot);
  await new FileRunStore(dir).save({
    runId, name: "original", status: "completed", source: "scriptPath", scriptPath: external, startedAt: 1,
  });
  assert.equal(await saveCommand(runId, "missing", { cwd }), 1);
  await symlink(external, path.join(dir, `${runId}.workflow.js`));
  assert.equal(await saveCommand(runId, "linked", { cwd }), 1);
  await writeFile(path.join(dir, "wf_invalid.workflow.js"), "throw new Error('invalid');");
  assert.equal(await saveCommand("wf_invalid", "invalid", { cwd }), 1);
  const moved = path.join(root, "moved-runs");
  await persistWorkflowScript(snapshot, "wf_relocated", dir, undefined);
  await rename(dir, moved);
  await symlink(moved, dir);
  assert.equal(await saveCommand("wf_relocated", "relocated", { cwd }), 1);
  assert.deepEqual(await readdir(cwd), []);
});

test("save neither replaces destinations nor follows linked registry directories", async (t) => {
  const { cwd, dir, root } = await setup(t);
  t.mock.method(process.stdout, "write", () => true);
  t.mock.method(process.stderr, "write", () => true);
  await persistWorkflowScript(snapshot, runId, dir, undefined);
  const config = path.join(cwd, ".claude");
  const workflowDir = path.join(config, "workflows");
  const external = path.join(root, "external");
  await mkdir(external);
  await symlink(external, config);
  assert.equal(await saveCommand(runId, "escape", { cwd }), 1);
  await rm(config);
  await mkdir(config);
  await symlink(external, workflowDir);
  assert.equal(await saveCommand(runId, "escape", { cwd }), 1);
  assert.deepEqual(await readdir(external), []);
  await rm(workflowDir);
  await mkdir(workflowDir);

  const existing = path.join(workflowDir, "existing.js");
  await writeFile(existing, "leave this intact");
  assert.equal(await saveCommand(runId, "existing", { cwd }), 1);
  assert.equal(await readFile(existing, "utf8"), "leave this intact");
  await symlink(path.join(external, "missing.js"), path.join(workflowDir, "linked.js"));
  assert.equal(await saveCommand(runId, "linked", { cwd }), 1);
  assert.deepEqual(await readdir(external), []);

  const outcomes = await Promise.all([saveCommand(runId, "race", { cwd }), saveCommand(runId, "race", { cwd })]);
  assert.deepEqual(outcomes.sort(), [0, 1]);
  assert.deepEqual((await readdir(workflowDir)).sort(), ["existing.js", "linked.js", "race.js"]);
});

test("save rejects metadata aliases and occupied script basenames in the destination registry", async (t) => {
  const { cwd, dir } = await setup(t);
  t.mock.method(process.stdout, "write", () => true);
  const errors: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => { errors.push(chunk); return true; });
  await persistWorkflowScript(snapshot, runId, dir, undefined);
  const workflowDir = path.join(cwd, ".claude", "workflows");
  await mkdir(workflowDir, { recursive: true });
  const existing = [
    { file: "a-existing.ts", name: "alias", script: snapshot.replace("`original`", '"alias"') },
    { file: "sibling.mjs", name: "sibling", script: snapshot },
    { file: "occupied.mts", name: "occupied", script: "reserved" },
  ];
  for (const { file, name, script } of existing) {
    const conflict = path.join(workflowDir, file);
    await writeFile(conflict, script);
    assert.equal(await saveCommand(runId, name, { cwd }), 1);
    assert.ok(errors.at(-1)?.includes(conflict));
    assert.equal(await readFile(conflict, "utf8"), script);
  }
  assert.deepEqual((await readdir(workflowDir)).sort(), existing.map(({ file }) => file).sort());
});
