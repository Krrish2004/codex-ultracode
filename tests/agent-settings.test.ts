import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseAgentSettings, resolveAgentSettings } from "../src/agent-settings.js";
import { sessionPath } from "../src/cli/ultracode.js";
import { WorkflowMcpServer } from "../src/mcp/server.js";

test("model and effort inherit independently from all, phase, label and index", () => {
  const settings = parseAgentSettings({
    all: { model: "gpt-6.2-sol", effort: "high" },
    agents: { "phase:Read": { effort: "medium" }, "label:Guide": { model: "gpt-6.3-astra" }, "2": { effort: "xhigh" } },
  });
  assert.deepEqual(resolveAgentSettings(settings, 1, {phase:"Read"}), {model:"gpt-6.2-sol",effort:"medium"});
  assert.deepEqual(resolveAgentSettings(settings, 2, {phase:"Read",label:"Guide"}), {model:"gpt-6.3-astra",effort:"xhigh"});
  assert.throws(() => parseAgentSettings({
    all: { model: "gpt-6.3-astra", effort: "persistent" }, agents: { 1: { model: "gpt-6.2-sol" } },
  }), /does not support/);
  assert.throws(() => parseAgentSettings({agents:{0:{model:"evil"}}}));
  assert.throws(() => parseAgentSettings({all:{effort:"persistent",model:"gpt-6.2-sol"}}));
  assert.throws(() => parseAgentSettings({all:{model:"--config",approval:"never"}}));
});

test("project settings round-trip between the CLI and MCP, with one-off overrides", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "agent-settings-"));
  const old = process.env.CODEX_WORKFLOW_HOME;
  process.env.CODEX_WORKFLOW_HOME = cwd;
  t.after(async () => {
    if (old === undefined) delete process.env.CODEX_WORKFLOW_HOME;
    else process.env.CODEX_WORKFLOW_HOME = old;
    await rm(cwd, {recursive:true,force:true});
  });
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [path.resolve("dist/cli.js"), "agents", ...args], {cwd})).stdout);
  const settings = {all:{model:"gpt-6.3-astra", effort:"xhigh"}};
  assert.deepEqual(await run("set","--agent-settings", JSON.stringify(settings)),settings);
  let argv: string[] = [];
  const server = new WorkflowMcpServer({ cwd, version:"1", launch: async args => {
    argv = args;
    return {runId:"wf_test",pid:1,log:""};
  }});
  t.after(() => server.close());
  const call = async (name: string, args: object) => {
    const data = await server.handle({id:1,jsonrpc:"2.0",method:"tools/call",params:{name,arguments:args}}) as any;
    return JSON.parse(data.result.content[0].text);
  };
  assert.deepEqual(await call("agent_settings",{}),settings);
  await call("ask",{task:"Review",agentSettings:{all:{effort:"medium"}}});
  assert.ok(argv.includes('--agent-settings={"all":{"effort":"medium"}}'));
  assert.deepEqual(await run("show"), settings);
  const session = sessionPath(cwd, "session-agent-settings");
  await writeFile(path.join(cwd, "project"), cwd);
  await writeFile(session, JSON.stringify({ all: { effort: "low" } }));
  const prior = process.env.CODEX_ULTRA_RUNTIME;
  process.env.CODEX_ULTRA_RUNTIME = cwd;
  t.after(() => { if (prior === undefined) delete process.env.CODEX_ULTRA_RUNTIME; else process.env.CODEX_ULTRA_RUNTIME = prior; });
  assert.equal(await run("compact"), 400000);
  assert.equal(await run("compact", "350000"), 350000);
  assert.deepEqual(await run("show"), {all:{effort:"low"}, autoCompactTokens:350000});
  const neighbor = await promisify(execFile)(process.execPath, [path.resolve("dist/cli.js"), "agents", "show"], {
    cwd, env: { ...process.env, CODEX_THREAD_ID: "other-chat" },
  });
  assert.deepEqual(JSON.parse(neighbor.stdout), {...settings, autoCompactTokens:350000});
  delete process.env.CODEX_ULTRA_RUNTIME;
  assert.deepEqual(await call("agent_settings", {}), {...settings, autoCompactTokens:350000});
  assert.equal(await run("compact", "default"), 400000);
  await assert.rejects(run("compact", "-1"));
  await call("agent_settings",{settings:{}});
  assert.deepEqual(await run("show"), {});
});
