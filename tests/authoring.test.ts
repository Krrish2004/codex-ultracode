import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runWorkflow, ScriptedAgentRunner } from "../src/index.js";
import { WorkflowMcpServer } from "../src/mcp/server.js";

const ask = await readFile(new URL("../workflows/ask.js", import.meta.url), "utf8");

async function audit(maxAgents: number, response: string, coverage: unknown = ["Cache expiry"], budget?: number) {
  const runner = new ScriptedAgentRunner(call => {
    if (call.phase === "Plan") return JSON.stringify({
      phases: [{ name: "Trace cache", tasks: [{ id: "ttl", question: "What expires?", kind: "investigate", dependsOn: [] }] }],
      coverage,
    });
    if (call.phase === "Verify") return JSON.stringify({ review: "Validated TTL", repair: null });
    if (call.phase === "Coverage") return response;
    if (call.phase === "Synthesize") return "Summary";
    return "TTL in cache.ts";
  });
  const run = await runWorkflow<string>(ask, {
    args: { ultra: true, task: "Check cache expiry and deletion", maxAgents },
    maxAgents, runner, ...(budget && { tokenBudget: budget }),
  });
  return { ...run, calls: runner.calls };
}

test("adversarial coverage receives all evidence and preserves disputes independently of synthesis", async () => {
  const run = await audit(5, JSON.stringify({
    checks: [{ supported: false, reason: "TTL is configurable" }], omissions: "Deletion",
  }));
  assert.deepEqual(run.phases, ["Plan", "Trace cache", "Verify", "Coverage", "Synthesize"]);
  const crossCheck = run.calls[3]!;
  assert.equal(crossCheck.options.provider, "verify");
  assert.match(crossCheck.prompt, /Cache expiry.*TTL in cache.ts.*Validated TTL/s);
  assert.match(run.calls.at(-1)!.prompt, /TTL is configurable/);
  assert.match(run.result, /Possible omission: Deletion.*Unconfirmed: Cache expiry.*Summary/s);
});

test("coverage cannot displace synthesis or silently approve omitted criteria", async () => {
  for (const run of [await audit(4, ""), await audit(5, "", undefined, 1800)]) {
    assert.equal(run.agentCount, 4);
    assert.equal(run.calls.at(-1)!.phase, "Synthesize");
    assert.match(run.result, /Budget left no room/);
  }
  const incomplete = await audit(5, '{"checks":[],"omissions":""}');
  assert.match(incomplete.result, /incomplete or invalid/);
  const invalid = await audit(5, "", [{ script: "throw 1" }]);
  assert.match(invalid.logs.join(" "), /invalid coverage criteria/);
  assert.ok(!invalid.calls.some(call => call.prompt.includes("throw 1")));
});

test("MCP generates and checks untrusted source with no installation or execution permission", async t => {
  const script = "export const meta = {name:'review', description:'review'}; throw new Error('never run')";
  const runner = new ScriptedAgentRunner(() => ({ script }));
  let launches = 0;
  const server = new WorkflowMcpServer({
    cwd: process.cwd(), version: "test", composeRunner: runner,
    launch: async () => { launches++; throw new Error("unexpected launch"); },
  });
  t.after(() => server.close());
  async function call(args: object, name = "compose_workflow") {
    const reply = await server.handle({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } }) as
      { result: { isError?: boolean; content: { text: string }[] } };
    return reply.result;
  }
  for (const args of [{ task: "Review", agentSettings: { autoCompactTokens: 310000 } }, { script }]) {
    const result = await call(args);
    assert.ok(!result.isError, result.content[0]!.text);
    const draft = JSON.parse(result.content[0]!.text);
    assert.equal(draft.executed, false);
    assert.equal(draft.script, script);
    assert.equal(draft.name, "review");
  }
  assert.equal(runner.calls[0]!.autoCompactTokens, 310000);
  for (const args of [{}, { task: "x", script }, { script: "bad" }, { script: script + "; process.exit()" }, { task: "x", run: true }]) {
    assert.equal((await call(args)).isError, true);
  }
  assert.equal((await call({ script }, "run_workflow")).isError, true);
  assert.equal(runner.calls.length, 1);
  assert.equal(launches, 0);
});

test("a repair and its recheck take priority over optional coverage", async () => {
  const runner = new ScriptedAgentRunner(call => {
    if (call.phase === "Plan") return JSON.stringify({
      phases: [{ name: "Inspect", tasks: [{ id: "ttl", question: "Expiry?", kind: "investigate", dependsOn: [] }] }],
      coverage: ["Expiry"],
    });
    if (call.phase === "Verify") return JSON.stringify({
      review: "Incomplete", repair: { taskId: "ttl", question: "What about overrides?" },
    });
    return "Evidence";
  });
  const run = await runWorkflow<string>(ask, {
    args: { ultra: true, task: "Check cache expiry", maxAgents: 6 },
    maxAgents: 6, runner,
  });
  assert.deepEqual(run.phases, ["Plan", "Inspect", "Verify", "Repair", "Recheck", "Synthesize"]);
  assert.match(run.result, /Budget left no room/);
});
