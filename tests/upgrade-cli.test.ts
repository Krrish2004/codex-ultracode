import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, rm, writeFile, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const exec = promisify(execFile);
const cli = path.resolve("dist/cli.js");

async function fixture(t:TestContext) {
  const cwd=await mkdtemp(path.join(tmpdir(),"upgrade-cli-"));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const run=async(...argv:string[])=>JSON.parse((await exec(process.execPath,[cli,...argv],{
    cwd,env:{...process.env,CODEX_WORKFLOW_HOME:cwd,CODEX_WORKFLOW_FAKE_AGENT:"1"}, timeout: 15000,
  })).stdout);
  return {run,cwd};
}

test("CLI save, snapshot recovery, positional replay, and single-run controls",async t=>{
  const {run,cwd}=await fixture(t);
  const file=path.join(cwd,"a.js");
  const script=(q:string)=>"export const meta = {name:'one',description:'test'}\nreturn [await agent('A'),await agent('"+q+"'),await agent('C')]";
  await writeFile(file,script('B'));
  const initial=await run("run",file,"--json");
  const saved=await run("save",initial.runId,"copy","--json");
  assert.equal(saved.name,"copy");
  assert.equal((await run("run","copy","--json")).workflowName,"copy");
  await writeFile(file,script("D"));
  const replay=await run("resume",initial.runId,"--json");
  assert.equal(replay.stats.cacheHits,1);
  await unlink(file);
  const snapshot=await run("resume",initial.runId,"--snapshot","--json");
  assert.deepEqual(snapshot.result,["fake:A","fake:D","fake:C"]);
  assert.equal(snapshot.stats.cacheHits,3);
  assert.equal(snapshot.source, "scriptPath");
  assert.equal(snapshot.scriptPath, file);
  await writeFile(file, script("E"));
  const fromSource = await run("resume", initial.runId, "--json");
  assert.deepEqual(fromSource.result, ["fake:A", "fake:E", "fake:C"]);
  await assert.rejects(run("stop-agent",initial.runId,"0"), /agent index/i);
  await assert.rejects(run("restart-agent",initial.runId,"1"), /controller|active|missing|ENOENT|connect/i);
});

test("snapshot replays retain the name and source of a named workflow", async t => {
  const { run, cwd } = await fixture(t);
  const workflows = path.join(cwd, ".claude", "workflows");
  await mkdir(workflows, { recursive: true });
  const script = path.join(workflows, "named.js");
  const source = (name: string, result: string) =>
    `export const meta = {name:${JSON.stringify(name)},description:"test"}\nreturn ${JSON.stringify(result)};`;
  await writeFile(script, source("named", "A"));
  const initial = await run("run", "named", "--json");
  await writeFile(path.join(cwd, "runs", `${initial.runId}.workflow.js`), source("archived-name", "A"));
  await unlink(script);
  const snapshot = await run("resume", initial.runId, "--snapshot", "--json");
  assert.equal(snapshot.result, "A");
  assert.equal(snapshot.workflowName, "named");
  assert.equal(snapshot.source, "named");
  assert.equal(snapshot.scriptPath, initial.scriptPath);
  await writeFile(script, source("named", "B"));
  assert.equal((await run("resume", initial.runId, "--json")).result, "B");
});

test("a partial snapshot replay retains the original script path", async t => {
  const { run, cwd } = await fixture(t);
  const scriptPath = path.join(cwd, "source.js");
  const meta = 'export const meta = {name:"one",description:"test"}\n';
  await writeFile(scriptPath, `${meta}throw new Error("partial snapshot");`);
  await assert.rejects(run("run", scriptPath, "--json"), /partial snapshot/);
  const [{ runId }] = await run("runs", "--json");
  await assert.rejects(run("resume", runId, "--snapshot", "--json"), /partial snapshot/);
  const [partial] = await run("runs", "--json");
  assert.equal(partial.status, "failed");
  assert.equal(partial.source, "scriptPath");
  assert.equal(partial.scriptPath, scriptPath);
  await writeFile(scriptPath, `${meta}return "B";`);
  assert.equal((await run("resume", runId, "--json")).result, "B");
});

test("size guidance and hard limits remain independent",async t=>{
  const {run,cwd}=await fixture(t);
  const a=await run("ask","--mode","ultra","--size","large","--max-agents","4","--json","Q");
  assert.ok(a.stats.agentCount<=4);
  const record=JSON.parse(await readFile(path.join(cwd,"runs",a.runId+".json"),"utf8"));
  assert.equal(record.args.maxAgents,4);
  assert.equal(record.args.size,"large");
  await assert.rejects(run("ask","--size","missing","Q"), /small|size/);
});

test("resuming a bundled question applies a CLI agent cap to both the planner and runner", async t => {
  const { run, cwd } = await fixture(t);
  const initial = await run("ask", "--mode", "ultra", "--json", "Q");
  const resumed = await run("resume", initial.runId, "--snapshot", "--max-agents", "4", "--json");
  assert.ok(resumed.stats.agentCount <= 4);
  const record = JSON.parse(await readFile(path.join(cwd, "runs", `${initial.runId}.json`), "utf8"));
  assert.equal(record.args.maxAgents, 4);
  assert.equal(record.limits.maxAgents, 4);
  await assert.rejects(run("resume", initial.runId, "--max-agents", "3", "--json"), /from 4 to 64/);
});

test("failed replay preserves the completed record and its saved script", async t => {
  const { run, cwd } = await fixture(t);
  const script = path.join(cwd, "source.js");
  await writeFile(script, 'export const meta = {name:"one",description:"test"}\nreturn await agent("original")');
  const initial = await run("run", script, "--json");

  await writeFile(script, 'export const meta = {name:"one",description:"test"}\nthrow new Error("replay regression")');
  await assert.rejects(run("resume", initial.runId, "--json"), /replay regression/);

  const record = JSON.parse(await readFile(path.join(cwd, "runs", `${initial.runId}.json`), "utf8"));
  assert.equal(record.status, "completed");
  assert.equal(record.result, "fake:original");
  assert.equal(record.lastResume.status, "failed");
  await run("save", initial.runId, "saved-success", "--json");
  assert.equal((await run("run", "saved-success", "--json")).result, "fake:original");
});

test("a failed replay keeps a historical suffix entry until a new replay completes", async t => {
  const { run, cwd } = await fixture(t);
  const script = path.join(cwd, "source.js");
  const meta = 'export const meta = {name:"one",description:"test"}\n';
  await writeFile(script, `${meta}return await agent("suffix")`);
  const initial = await run("run", script, "--json");
  const record = JSON.parse(await readFile(path.join(cwd, "runs", `${initial.runId}.json`), "utf8"));
  const entryPath = path.join(cwd, "journal", initial.runId, `${record.agentCalls[0].key}.json`);
  const entry = JSON.parse(await readFile(entryPath, "utf8"));
  await writeFile(entryPath, JSON.stringify({ ...entry, result: "archived", sessionId: "archived-session" }));

  const moved = `${meta}await agent("new first"); const suffix = await agent("suffix");`;
  await writeFile(script, `${moved} throw new Error("suffix failed");`);
  await assert.rejects(run("resume", initial.runId, "--json"), /suffix failed/);
  assert.equal(JSON.parse(await readFile(entryPath, "utf8")).result, "archived");
  assert.equal(JSON.parse(await readFile(entryPath, "utf8")).sessionId, "archived-session");

  const marker = path.join(cwd, "suffix-ready");
  await writeFile(script, `${moved} await Bun.write(${JSON.stringify(marker)}, "ready"); await Bun.sleep(60000);`);
  const cancelled = assert.rejects(run("resume", initial.runId, "--json"), /Cancelled/);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !await access(marker).then(() => true, () => false)) await delay(25);
  await run("cancel", initial.runId, "--json");
  await cancelled;
  await access(marker);
  assert.equal(JSON.parse(await readFile(entryPath, "utf8")).result, "archived");

  await writeFile(script, `${moved} return suffix;`);
  const resumed = await run("resume", initial.runId, "--json");
  assert.equal(resumed.stats.cacheHits, 0);
  assert.equal(JSON.parse(await readFile(entryPath, "utf8")).result, "fake:suffix");
});
