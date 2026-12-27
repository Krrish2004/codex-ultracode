import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSettings, withProjectCompaction, type AgentSettings } from "../agent-settings.js";
import { atomicWriteFile } from "../atomic-file.js";
import { WorkflowInputError } from "../errors.js";
import { parseWorkflowScript } from "../parser.js";
import { workflowDataDir } from "../paths.js";
import { runWorkflow } from "../runtime.js";
import { assertStrictScript } from "../strict.js";
import type { WorkflowAgentRunner, WorkflowRunnerResolver } from "../types.js";
import { addUsage, EMPTY_USAGE, formatUsage } from "../usage.js";
import { createInterface } from "node:readline/promises";
import type { RunFlags } from "./commands.js";

const guidePath = fileURLToPath(new URL("../../docs/authoring.md", import.meta.url));
const readOnlyConfig = fileURLToPath(new URL("../../workflows/readonly.config.mjs", import.meta.url));
const MAX_ATTEMPTS = 3;

const COMPOSE = `export const meta = { name: 'compose', description: 'Write a workflow script for one task.' }
return await agent(args.prompt, {
  provider: args.provider, label: 'Write workflow', context: args.guide,
  schema: { type: 'object', required: ['script'], additionalProperties: false, properties: { script: { type: 'string' } } },
})`;

/** Parse as data only. Passing strict checks is not permission to execute a draft. */
export function validateDraft(script: string) {
  const { meta } = parseWorkflowScript(script);
  assertStrictScript(script);
  return { script, name: meta.name };
}

/** Asks one agent for a script and returns it only once it parses and passes the strict check. */
export async function composeScript(
  task: string, runner: WorkflowAgentRunner | WorkflowRunnerResolver, cwd: string, signal?: AbortSignal, settings?: AgentSettings,
  provider: "codex" | "verify" = "codex",
): Promise<{ script: string; name: string; usage: string }> {
  const guide = await readFile(guidePath, "utf8");
  const saved = await readAgentSettings(cwd);
  const agentSettings = withProjectCompaction(saved, settings);
  const request = "Write one workflow script for the task below, following the guide in the shared context. Look at the project " +
    "first when that helps you choose what to split up. The script runs in strict mode with read-only agents. Do not set " +
    "provider or model. Adapt the check recipes to this task, or use a patterns helper when it fits as is. " +
    "Scale the number of agents to the task and never drop coverage without calling log(). " +
    `Return the complete script, starting with export const meta.\n\nTask: ${JSON.stringify(task)}`;
  let problem = "";
  let usage = EMPTY_USAGE;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const run = await runWorkflow<{ script: string } | null>(COMPOSE, {
      agentSettings,
      args: { guide, prompt: request + problem, provider }, runner, cwd, ...(signal ? { signal } : {}),
    });
    usage = addUsage(usage, run.usage);
    const script = run.result?.script;
    if (!script) throw new Error(run.failures[0]?.error ?? "no script was returned");
    try {
      return { ...validateDraft(script), usage: formatUsage(usage) };
    } catch (error) {
      problem = `\n\nYour last script was rejected: ${error instanceof Error ? error.message : String(error)}\nLast script:\n${script}`;
    }
  }
  throw new WorkflowInputError(`no valid script after ${MAX_ATTEMPTS} attempts.${problem.split("\nLast script:")[0]}`);
}

/** An agent wrote the script after reading the project, and strict mode is not a sandbox, so a person decides. */
async function confirmRun(script: string, signal: AbortSignal): Promise<boolean> {
  // Control characters could hide part of the script from the person reading it.
  process.stderr.write(`\n${script.replace(/[^\P{C}\n\t]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)}\n\n`);
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question("An agent wrote this script. It runs as local code on your machine. Run it? [y/N] ", { signal });
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

/** `codex-workflow compose [--run] -- "task"` */
export async function composeCommand(task: string, flags: RunFlags & { run?: boolean }): Promise<number> {
  if (!task.trim()) {
    console.error('Usage: codex-workflow compose [--run] -- "Your task"');
    return 2;
  }
  const { extractTokenBudget } = await import("../budget.js");
  const { readOnlyRunner, runCommand } = await import("./commands.js");
  const request = extractTokenBudget(task);
  const budget = flags.budget ?? request.budget;
  const cwd = path.resolve(flags.cwd ?? process.cwd());
  if (flags.run && !(process.stdin.isTTY && process.stderr.isTTY)) {
    console.error("error: compose --run asks you to approve the script, so it needs a terminal. Leave out --run, read the script, then run it.");
    return 2;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  let file: string;
  let approved = false;
  try {
    // Custom configs retain their established composition provider and its permissions.
    const provider = flags.config && path.resolve(flags.config) !== readOnlyConfig ? "verify" : "codex";
    const runner = await readOnlyRunner(cwd, flags);
    const { script, name, usage } = await composeScript(request.task, runner, cwd, abort.signal, flags.agentSettings, provider);
    const hash = createHash("sha256").update(script).digest("hex").slice(0, 12);
    file = path.join(workflowDataDir(), "scripts", `${name.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 60)}-${hash}.js`);
    await atomicWriteFile(file, script);
    process.stderr.write(`Wrote ${file}\n  tokens: ${usage}\n`);
    if (flags.run) approved = await confirmRun(script, abort.signal);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.off("SIGINT", stop);
  }
  if (!approved) {
    if (flags.json) console.log(JSON.stringify({ scriptPath: file }));
    else console.log(`Read the script, then run it:\n  codex-workflow run ${JSON.stringify(file)} --strict --config ${JSON.stringify(readOnlyConfig)}`);
    return 0;
  }
  const { run: _run, ...rest } = flags;
  return runCommand(file, {
    "max-agents": "24", ...rest, ...(budget ? { budget } : {}), strict: true, config: readOnlyConfig, "no-web": flags["no-web"] ?? !flags.open,
  });
}
