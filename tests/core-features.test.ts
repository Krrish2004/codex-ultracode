import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentTypeResolver, parseAgentDefinition } from "../src/agent-types.js";
import {
  CodexSdkAgentRunner, InMemoryWorkflowJournal, runWorkflow, ScriptedAgentRunner, WorkflowRegistry,
  type WorkflowAgentCall, type WorkflowAgentRunner, type WorkflowRunOptions,
} from "../src/index.js";
import { listMcpServers, mcpOverrides, narrowSandbox } from "../src/runners/access.js";
import { forkArgs } from "../src/runners/codex-fork.js";
import { buildPrompt } from "../src/runners/codex-sdk.js";
import { priceUsage } from "../src/usage.js";
import { buildWorkflowResolver } from "../src/workflow-tool.js";

const run = <T = any>(body: string, options: WorkflowRunOptions) =>
  runWorkflow<T>(`export const meta = { name: 't', description: 'd' }\n${body}`, options);
const call = (over: Partial<WorkflowAgentCall> = {}): WorkflowAgentCall =>
  ({ prompt: "task", options: {}, index: 1, runId: "r", cacheKey: "k", ...over });
async function dir(t: TestContext): Promise<string> {
  const made = await mkdtemp(path.join(tmpdir(), "core-"));
  t.after(() => rm(made, { recursive: true, force: true }));
  return made;
}
const VALUE = "{ type: 'object', required: ['v'], properties: { v: { type: 'number' } } }";

test("an impossible schema fails before any agent runs", async () => {
  let calls = 0;
  const runner = new ScriptedAgentRunner(() => { calls++; return "{}"; });
  await assert.rejects(run("return agent('x', { schema: { type: 'object', required: ['a'], properties: { b: {} } } })", { runner }), /undeclared properties: a/);
  await assert.rejects(run("return agent('x', { schema: { type: 'nonsense' } })", { runner }), /schema is invalid/);
  assert.equal(calls, 0);
});

test("an invalid result is corrected in the same session before the task is rerun", async () => {
  const seen: string[] = [];
  const runner: WorkflowAgentRunner = {
    async run(_call, _signal, onMeta) { seen.push("run"); onMeta?.({ sessionId: "s1", outputTokens: 10 }); return "not json"; },
    async repair(_call, session, problem, _signal, onMeta) {
      seen.push(`repair ${session}`); assert.match(problem, /JSON/); onMeta?.({ outputTokens: 3 }); return '{"v":1}';
    },
  };
  const result = await run(`const r = await agent('x', { schema: ${VALUE} }); return { r, spent: budget.spent() }`, { runner });
  assert.deepEqual(result.result, { r: { v: 1 }, spent: 13 });
  assert.deepEqual(seen, ["run", "repair s1"]);
});

test("a failed nested workflow is null in parallel, while a cap still stops the run", async () => {
  const registry = new WorkflowRegistry();
  registry.register("export const meta = { name: 'bad', description: 'd' }\nthrow new Error('broken')", "built-in");
  registry.register("export const meta = { name: 'many', description: 'd' }\nfor (const i of [1,2,3]) await agent('a' + i)\nreturn 1", "built-in");
  const options = { runner: new ScriptedAgentRunner(() => "ok"), resolveWorkflow: buildWorkflowResolver(registry) };
  const body = (name: string) => `return parallel([() => workflow('${name}'), () => agent('fine')])`;
  assert.deepEqual((await run(body("bad"), options)).result, [null, "ok"]);
  assert.deepEqual((await run(body("missing"), options)).result, [null, "ok"]);
  await assert.rejects(run(body("many"), { ...options, maxAgents: 2 }), /cap reached/);
});

test("prompts that share a context are identical until the task-specific part", () => {
  const prompt = (label: string, task: string) =>
    buildPrompt(call({ prompt: task, sharedContext: "NOTES ".repeat(50), options: { label, phase: label } }), "base", false);
  const [a, b] = [prompt("one", "first"), prompt("two", "second")];
  let same = 0;
  while (a[same] === b[same]) same++;
  assert.ok(same > a.indexOf("</shared_context>"));
});

test("context packs read once, refresh only changed files and survive a resume", async (t) => {
  const cwd = await dir(t), contextDir = await dir(t);
  await writeFile(path.join(cwd, "a.ts"), "a1"); await writeFile(path.join(cwd, "b.ts"), "b1");
  const builds: string[][] = []; const contexts: string[] = [];
  const runner = new ScriptedAgentRunner((item) => {
    if (item.options.schema) {
      const files = [...item.prompt.matchAll(/^- (.+)$/gm)].map((match) => match[1]!);
      builds.push(files);
      return { overview: "o", files: files.map((file) => ({ path: file, notes: `${file} v${builds.length}` })) };
    }
    contexts.push(item.sharedContext ?? "");
    return "ok";
  });
  const journal = new InMemoryWorkflowJournal();
  const body = "const c = await context({ name: 'core', files: ['*.ts'] })\nreturn parallel([1,2].map(i => () => agent('t' + i, { context: c })))";
  const options = { runner, cwd, contextDir, journal };
  await run(body, { ...options, runId: "one" });
  assert.deepEqual(builds, [["a.ts", "b.ts"]]);
  assert.match(contexts[0]!, /a\.ts v1[\s\S]*b\.ts v1/);
  await run(body, { ...options, runId: "two" });
  assert.equal(builds.length, 1, "an unchanged pack costs nothing");
  const resumed = await run(body, { ...options, runId: "one" });
  assert.equal(resumed.cacheHits, 3, "a resumed run repeats the same calls");
  await writeFile(path.join(cwd, "b.ts"), "b2");
  await run(body, { ...options, runId: "three" });
  assert.deepEqual(builds[1], ["b.ts"]);
  assert.match(contexts.at(-1)!, /a\.ts v1[\s\S]*b\.ts v2/);
  await assert.rejects(run("return context({ name: 'x', files: ['../*'] })", options), /outside the project|too large|no files/);
});

test("the first call for a context starts before the others", async () => {
  const events: string[] = [];
  const runner: WorkflowAgentRunner = {
    reportsResponding: true,
    async run(item, _signal, onMeta) {
      events.push(`start ${item.prompt}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      events.push(`responding ${item.prompt}`);
      onMeta?.({ responding: true });
      await new Promise((resolve) => setTimeout(resolve, 60));
      return "ok";
    },
  };
  await run("return parallel(['a','b','c'].map(p => () => agent(p, { context: 'shared' })))", { runner, concurrency: 3 });
  assert.deepEqual(events.slice(0, 2), ["start a", "responding a"]);
  assert.equal(events.filter((event) => event.startsWith("start")).length, 3);
});

test("fork opens one shared session and falls back when a backend cannot", async () => {
  let primes = 0; const from: (string | undefined)[] = [];
  const runner: WorkflowAgentRunner = {
    async run(item) { from.push(item.forkFrom); return "ok"; },
    async prime(_call, _signal, onMeta) { primes++; onMeta?.({ sessionId: "hidden", usage: { input: 5, cachedInput: 0, cacheWrite: 0, output: 1 } }); return "base"; },
  };
  const body = "return parallel([1,2,3].map(i => () => agent('p' + i, { context: 'shared', fork: true })))";
  const forked = await run(body, { runner });
  assert.equal(primes, 1); assert.deepEqual(from, ["base", "base", "base"]); assert.equal(forked.usage.input, 5);
  const texts: (string | undefined)[] = [];
  const plain = await run(body, { runner: new ScriptedAgentRunner((item) => { texts.push(item.sharedContext); return "ok"; }) });
  assert.deepEqual(texts, ["shared", "shared", "shared"]);
  assert.equal(plain.logs.filter((line) => /fork is not supported/.test(line)).length, 1);
  await assert.rejects(run("return agent('x', { fork: true })", { runner }), /needs context/);
});

test("the Codex runner forks through the CLI with matching settings", async (t) => {
  const cwd = await dir(t), command = path.join(cwd, "codex"), record = path.join(cwd, "record.json");
  await writeFile(command, `#!${process.execPath}
const fs = require("node:fs"); const args = process.argv.slice(2);
const at = args.indexOf("--output-schema");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, stdin: fs.readFileSync(0, "utf8"), schema: at < 0 ? null : JSON.parse(fs.readFileSync(args[at + 1], "utf8")) }));
for (const e of [{type:"thread.started",thread_id:"child"},{type:"item.completed",item:{type:"agent_message",text:'{"v":2}'}},{type:"turn.completed",usage:{input_tokens:100,cached_input_tokens:80,output_tokens:4}}]) console.log(JSON.stringify(e));
`);
  await chmod(command, 0o755);
  const metas: any[] = [];
  const runner = new CodexSdkAgentRunner({ command, cwd, mcpServers: { configured: ["one", "two"], bundled: ["plug"] }, mcp: ["one"], sandboxMode: "workspace-write",
    pricing: { input: 1, cachedInput: 0.1, output: 10 } });
  const result = await runner.run(call({ forkFrom: "parent", sharedContext: "SECRET-CONTEXT",
    options: { effort: "low", access: { sandbox: "read-only" }, schema: { type: "object", properties: { v: { type: "number" } } } } }), undefined, (meta) => metas.push(meta));
  assert.equal(result, '{"v":2}');
  const saved = JSON.parse(await readFile(record, "utf8"));
  const text = saved.args.join(" ");
  assert.match(text, /--sandbox read-only/); assert.match(text, /model_reasoning_effort="low"/);
  assert.match(text, /mcp_servers\.two\.enabled=false/); assert.doesNotMatch(text, /mcp_servers\.one/); assert.match(text, /features\.plugins=false/);
  assert.deepEqual(saved.args.slice(-3), ["--", "parent", "-"]);
  assert.doesNotMatch(saved.stdin, /SECRET-CONTEXT/, "the parent session already holds the context");
  assert.equal(saved.schema.additionalProperties, false);
  assert.ok(metas.some((meta) => meta.sessionId === "child"));
  const usage = metas.find((meta) => meta.usage).usage;
  assert.ok(Math.abs(usage.costUsd - (20 + 8 + 40) / 1e6) < 1e-12);
});

test("effort, access and agent types reach the backend and only narrow access", async (t) => {
  const seen: any[] = [];
  const thread = { id: "s", async run() { return { finalResponse: "ok", usage: { output_tokens: 1 } }; } };
  const runner = new CodexSdkAgentRunner({ codex: { startThread(options: any) { seen.push(options); return thread; } } as any,
    sandboxMode: "read-only", modelReasoningEffort: "high", networkAccessEnabled: true, webSearchMode: "live" });
  await runner.run(call({ options: { effort: "low", access: { sandbox: "danger-full-access", network: false, webSearch: false } } }));
  assert.equal(seen[0].sandboxMode, "read-only"); assert.equal(seen[0].modelReasoningEffort, "low");
  assert.equal(seen[0].networkAccessEnabled, false); assert.equal(seen[0].webSearchEnabled, false); assert.equal(seen[0].webSearchMode, undefined);
  await assert.rejects(run("return agent('x', { effort: 'huge' })", { runner }), /effort must be one of/);
  const servers = { configured: ["a", "b.c", "codex-workflow"], bundled: ["p", "q"] };
  const off = ["features.plugins=false", "features.apps=false"];
  assert.deepEqual(mcpOverrides(servers), ["mcp_servers.codex-workflow.enabled=false"]);
  assert.deepEqual(mcpOverrides(servers, undefined, ["a"]), ['mcp_servers={"b.c"={enabled=false}}', "mcp_servers.codex-workflow.enabled=false", ...off]);
  assert.ok(!mcpOverrides(servers, ["p", "q"]).includes(off[0]!));
  assert.throws(() => mcpOverrides(servers, ["p"]), /all of these or none/);
  assert.throws(() => mcpOverrides(servers, ["typo"]), /unknown MCP server/);

  const cwd = await dir(t);
  await mkdir(path.join(cwd, ".claude", "agents"), { recursive: true });
  await writeFile(path.join(cwd, ".claude", "agents", "auditor.md"), "---\nname: auditor\ntools: Read, Grep, Bash\nmodel: opus\neffort: low\n---\nCheck every claim.");
  const calls: WorkflowAgentCall[] = [];
  await run("return agent('x', { agentType: 'auditor', provider: 'p' })", { cwd, resolveAgentType: agentTypeResolver(cwd, cwd),
    runner: new ScriptedAgentRunner((item) => { calls.push(item); return "ok"; }) });
  assert.equal(calls[0]!.options.effort, "low"); assert.equal(calls[0]!.options.model, undefined);
  assert.equal(narrowSandbox("workspace-write", calls[0]!), "read-only");
  assert.match(buildPrompt(calls[0]!, undefined, false), /Check every claim/);
  assert.equal(parseAgentDefinition("w", "---\ntools: Read, Edit\n---\nx").readOnly, false);
  assert.equal(await agentTypeResolver(cwd, cwd)("../secret"), undefined);
});

test("handoff keeps short reports and stores long ones", async (t) => {
  const reportDir = await dir(t);
  const { result } = await run("return [await handoff('short'), await handoff('x'.repeat(5000), { limit: 100 }), await handoff(null)]",
    { reportDir, runner: new ScriptedAgentRunner(() => "") });
  assert.equal(result[0], "short"); assert.equal(result[2], null); assert.ok(result[1].length < 400);
  assert.equal((await readFile(/Full report: (.+)\]/.exec(result[1])![1]!, "utf8")).length, 5000);
});

test("strict mode blocks host access and allows ordinary code", async () => {
  const options = { strict: true, runner: new ScriptedAgentRunner(() => "ok") };
  for (const code of ["Date.now()", "Math.random()", "new Date()", "process.env", "Bun.file('x')", "await import('node:fs')", "fetch('x')", "(()=>1).constructor('x')", "Date['now']()", "Math['ran' + 'dom']()"]) {
    await assert.rejects(run(`return ${code}`, options), /strict mode does not allow/, code);
  }
  const { result } = await run("const o = { process: 1 }\nreturn [Math.max(1, 2), new Date(0).getTime(), o.process, await agent('x')]", options);
  assert.deepEqual(result, [2, 0, 1, "ok"]);
});

test("quality patterns never count a missing vote as agreement", async () => {
  const runner = new ScriptedAgentRunner(({ prompt, options }) => {
    if (options.label?.startsWith("Judge")) return { scores: [{ candidate: 0, score: 3, reason: "" }, { candidate: 1, score: 8, reason: "" }] };
    if (options.label?.startsWith("Check claim 1")) return { refuted: false, reason: "" };
    if (options.label === "Check claim 2.1") return { refuted: false, reason: "" };
    if (options.label?.startsWith("Check claim 2")) throw new Error("down");
    if (options.label === "Find gaps") return { gaps: ["tests"] };
    return prompt;
  });
  const { result } = await run(`
const j = await patterns.judge({ prompts: ['p0', 'p1'], criteria: 'c' })
const r = await patterns.refute({ claims: ['good', 'unknown'] })
const d = await patterns.untilDry({ find: async (round) => round < 2 ? [round, 0] : [] })
const capped = await patterns.untilDry({ find: async (round) => [round], maxRounds: 3 })
const s = await patterns.sweep({ task: 't', angles: ['x', 'y'] })
return { j: [j.winner, j.value], r: r.map(x => [x.survives, x.verified]), d: [d.items, d.complete], capped: capped.complete, s: s.reports.length, g: await patterns.critic({ task: 't', work: 'w' }) }`,
  { runner, agentMaxAttempts: 1 });
  assert.deepEqual(result, { j: [1, "p1"], r: [[true, true], [false, false]], d: [[0, 1], true], capped: false, s: 2, g: ["tests"] });
});

test("pricing counts cached input once", () => {
  assert.equal(priceUsage({ input: 1_000_000, cachedInput: 600_000, cacheWrite: 0, output: 0 }, { input: 2, cachedInput: 0.2, output: 1 }).costUsd, 0.92);
});

test("a resumed run repeats the same calls even after its files changed", async (t) => {
  const cwd = await dir(t), contextDir = await dir(t);
  await mkdir(path.join(cwd, ".claude/agents"), { recursive: true });
  for (const name of ["x", "y", "z"]) await writeFile(path.join(cwd, `.claude/agents/${name}.md`), `${name} ${"pad ".repeat(name === "x" ? 6000 : 1)}`);
  await writeFile(path.join(cwd, "a.ts"), "one"); await writeFile(path.join(cwd, "empty.ts"), "");
  const order: string[][] = [];
  const body = `const spec = { name: 'c', files: ['*.ts'] }
const first = await context(spec)
const made = await parallel(['x','y','z'].map(agentType => () => agent('do', { agentType, context: first })))
await agent('edit a.ts')
return [made, await agent('after', { context: await context(spec) })]`;
  const go = async (journal: InMemoryWorkflowJournal) => {
    const seen: string[] = [];
    const runner = new ScriptedAgentRunner(async (item) => {
      if (item.options.schema) return { overview: "o", files: [{ path: "./a.ts", notes: "notes " + order.length + seen.length }, { path: "empty.ts", notes: "" }] };
      if (item.prompt === "edit a.ts") await writeFile(path.join(cwd, "a.ts"), "two");
      return item.sharedContext ?? "ok";
    });
    const result = await run(body, { runner, cwd, contextDir, journal, runId: "same", resolveAgentType: agentTypeResolver(cwd, cwd),
      onProgress: (event) => { if (event.type === "agent" && (event.state === "started" || event.state === "cached")) seen[event.index! - 1] = event.key!; } });
    order.push(seen);
    return { result, calls: runner.calls.length };
  };
  const journal = new InMemoryWorkflowJournal();
  const first = await go(journal);
  assert.equal(first.calls, 7, "two readings, three roles, one edit and one follow-up");
  for (let i = 0; i < 5; i++) {
    const again = await go(journal);
    assert.equal(again.calls, 0); assert.deepEqual(again.result.result, first.result.result);
    assert.deepEqual(order.at(-1), order[0], "calls keep their numbers");
  }
});

test("mistyped access limits are rejected and read-only definitions stay read-only", async () => {
  const runner = new ScriptedAgentRunner(() => "ok");
  for (const access of ["'read-only'", "{ sandBox: 'read-only' }", "{ network: 'no' }", "{ mcp: 'x' }"]) {
    await assert.rejects(run(`return agent('x', { access: ${access} })`, { runner }), /access/, access);
  }
  const readOnly = (front: string) => parseAgentDefinition("n", `---\n${front}\n---\nbody`).readOnly;
  assert.equal(readOnly("tools:\n  - Read\n  - Grep # search"), true);
  assert.equal(readOnly("tools:\n- Read\n- Write"), false);
  assert.equal(readOnly("disallowedTools: Write, Edit"), true);
  assert.equal(readOnly('tools: ["Read", "Bash(git log:*, git diff:*)"]'), true);
  assert.equal(readOnly("description: writes"), false);
  assert.throws(() => readOnly("tools:"), /could not be read/);
  const offline = call({ options: { access: { network: false } } });
  assert.equal(narrowSandbox("danger-full-access", offline), "workspace-write");
  assert.equal(narrowSandbox("read-only", offline), "read-only");
});

test("MCP limits fail closed when Codex cannot list its servers", async (t) => {
  const cwd = await dir(t), command = path.join(cwd, "codex");
  await writeFile(command, `#!${process.execPath}\nconst off = process.argv.includes("features.plugins=false"); console.log(JSON.stringify([{ name: "a" }, ...(off ? [] : [{ name: "plug" }])]))`);
  await chmod(command, 0o755);
  assert.deepEqual(await listMcpServers(command, cwd, process.env), { configured: ["a"], bundled: ["plug"], own: [] });
  const runner = new CodexSdkAgentRunner({ command: path.join(cwd, "none"), cwd, mcp: false });
  await assert.rejects(runner.run(call()), /could not list its MCP servers/);
});

test("a fork that never starts falls back to sending the context", async () => {
  const from: (string | undefined)[] = [];
  const runner: WorkflowAgentRunner = {
    async run(item) { from.push(item.forkFrom); if (item.forkFrom) throw new Error("no such command"); return item.sharedContext; },
    async prime(_call, _signal, onMeta) { onMeta?.({ outputTokens: 4 }); return "base"; },
  };
  const { result, logs } = await run("return [await agent('a', { context: 's', fork: true }), await agent('b', { context: 's', fork: true }), budget.spent()]", { runner, agentMaxAttempts: 1 });
  assert.deepEqual(from, ["base", undefined, undefined]);
  assert.deepEqual(result.slice(0, 2), ["s", "s"]); assert.equal(result[2], 6);
  assert.match(logs.join(), /could not fork/);
});

test("agents of a failed nested workflow are cancelled", async () => {
  const registry = new WorkflowRegistry();
  registry.register("export const meta = { name: 'bad', description: 'd' }\nagent('slow'); await agent('quick'); throw new Error('broken')", "built-in");
  let stopped = false;
  const runner: WorkflowAgentRunner = { run: (item, signal) => item.prompt !== "slow" ? new Promise((done) => setTimeout(done, 50, "ok"))
    : new Promise((_resolve, reject) => signal!.addEventListener("abort", () => { stopped = true; reject(new Error("aborted")); })) };
  const { result } = await run("const r = await parallel([() => workflow('bad')]); return [r, await agent('next')]", { runner, resolveWorkflow: buildWorkflowResolver(registry) });
  assert.deepEqual(result, [[null], "ok"]); assert.equal(stopped, true);
});

test("schemas can share an $id, and failed searches are not reported as complete", async () => {
  const runner = new ScriptedAgentRunner(() => '{"v":1}');
  const schema = "{ $id: 'x', type: 'object', properties: { v: { type: 'number' } } }";
  assert.deepEqual((await run(`return parallel([1, 2].map(i => () => agent('a' + i, { schema: ${schema} })))`, { runner })).result, [{ v: 1 }, { v: 1 }]);
  assert.equal((await run("return (await patterns.untilDry({ find: async () => null })).complete", { runner })).result, false);
  await assert.rejects(run("return Temporal.Now.instant()", { runner, strict: true }), /strict mode/);
});
