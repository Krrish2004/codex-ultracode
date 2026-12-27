import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAgentSettings, withProjectCompaction } from "../src/agent-settings.js";
import { CodexSdkAgentRunner, InMemoryWorkflowJournal, runWorkflow, ScriptedAgentRunner } from "../src/index.js";
import type { WorkflowAgentCall } from "../src/types.js";

test("autoCompactTokens accepts only positive safe integers", () => {
  assert.deepEqual(parseAgentSettings({ all: { effort: "high" }, autoCompactTokens: 350_000 }), {
    all: { effort: "high" }, autoCompactTokens: 350_000,
  });
  for (const value of [0, -1, 1.5, "400000", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseAgentSettings({ autoCompactTokens: value }), /positive safe integer/);
  }
});

test("the runtime dispatches the requested threshold and preserves its resume cache identity", async () => {
  const journal = new InMemoryWorkflowJournal();
  const runner = new ScriptedAgentRunner((call) => String(call.autoCompactTokens));
  const script = 'export const meta = {name:"compact",description:"test"}; return agent("compact");';
  const run = (autoCompactTokens: number) => runWorkflow(script, {
    runId: "wf_compact",
    runner,
    journal,
    agentSettings: { autoCompactTokens },
  });

  assert.equal((await run(350_000)).result, "350000");
  assert.equal((await run(350_000)).cacheHits, 1);
  const changed = await run(365_000);
  assert.equal(changed.cacheHits, 0);
  assert.equal(changed.result, "365000");
});

test("Codex fresh, resumed, primed and forked turns receive compaction and permissions together", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-auto-compact-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = path.join(cwd, "codex");
  const log = path.join(cwd, "args.jsonl");
  await writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
for (const event of [
  {type:"thread.started",thread_id:"thread"},
  {type:"item.completed",item:{type:"agent_message",text:"ok"}},
  {type:"turn.completed",usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}},
]) console.log(JSON.stringify(event));
`, { mode: 0o755 });
  const config = { command, cwd, mcpServers: { configured: ["tool"], bundled: [] }, mcp: false };
  const call: WorkflowAgentCall = { prompt: "test", options: {}, index: 1, runId: "wf_compact", cacheKey: "k" };
  const runner = new CodexSdkAgentRunner(config);
  assert.equal(await runner.run(call), "ok");
  assert.equal(await runner.run({ ...call, autoCompactTokens: 350_000 }), "ok");
  assert.equal(await runner.repair({ ...call, autoCompactTokens: 350_000 }, "thread", "invalid"), "ok");
  assert.equal(await runner.prime({ ...call, autoCompactTokens: 350_000 }), "thread");
  assert.equal(await runner.run({ ...call, autoCompactTokens: 350_000, forkFrom: "thread" }), "ok");
  assert.equal(await runner.run(call), "ok");
  const explicitlyConfigured = new CodexSdkAgentRunner({
    ...config,
    codexOptions: {
      config: { model_auto_compact_token_limit: 300_000, show_raw_agent_reasoning: true },
      configOverrides: ["model_auto_compact_token_limit=320000"],
    },
  });
  assert.equal(await explicitlyConfigured.run(call), "ok");
  assert.equal(await explicitlyConfigured.run({ ...call, autoCompactTokens: 360_000 }), "ok");

  const argv = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(argv.map((args) => args.filter((arg) => arg.startsWith("model_auto_compact_token_limit=")).at(-1)),
    [400_000, 350_000, 350_000, 350_000, 350_000, 400_000, 320_000, 360_000].map((tokens) => `model_auto_compact_token_limit=${tokens}`));
  assert.ok(argv.every((args) => args.includes("mcp_servers.tool.enabled=false")));
  assert.ok(argv[2]?.includes("resume"));
  assert.ok(argv[2]?.includes("read-only"));
  assert.ok(argv[4]?.includes("fork"));
  assert.ok(argv[6]?.includes("show_raw_agent_reasoning=true"));
});

test("model-only routing overrides preserve a project compaction threshold", () => {
  const project = {autoCompactTokens: 310000, all:{effort:"high"}} as const;
  const replacement = {all:{effort:"medium"}} as const;
  assert.deepEqual(withProjectCompaction(project,replacement), {...replacement,autoCompactTokens:310000});
  assert.deepEqual(withProjectCompaction(project,{autoCompactTokens:400000}), {autoCompactTokens:400000});
  assert.deepEqual(withProjectCompaction({},replacement),replacement);
  assert.deepEqual(replacement,{all:{effort:"medium"}});
});
