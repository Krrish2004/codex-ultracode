import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { loadProviderConfig } from "../providers/config.js";
import { CodexSdkAgentRunner, type CodexSdkAgentRunnerOptions } from "../runners/codex-sdk.js";
import { runWorkflow } from "../runtime.js";
import { controlRun, openControl } from "./control.js";

const SCRIPT = `export const meta = { name: 'self-test', description: 'Run two synthetic Codex tasks' }
return parallel([
  () => agent('What is 11 + 8? Reply with only the integer.', { label: 'Addition' }),
  () => agent('What is 6 times 7? Reply with only the integer.', { label: 'Multiplication' }),
])`;

async function createRunner(root: string, cwd: string): Promise<CodexSdkAgentRunner> {
  const { config } = await loadProviderConfig(fileURLToPath(new URL("../../workflows/readonly.config.mjs", import.meta.url)));
  const provider = config.default && config.providers[config.default];
  if (!provider || provider.backend !== "codex" || provider.sandbox !== "read-only" ||
      provider.approval !== "never" || provider.mcp !== false ||
      provider.networkAccess !== false || provider.webSearch !== false) {
    throw new Error("The bundled self-test provider must restrict Codex to read-only access.");
  }
  const codexHome = path.join(root, ".codex");
  await mkdir(codexHome, { mode: 0o700 });
  const env: Record<string, string> = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: path.join(root, ".config"),
    XDG_DATA_HOME: path.join(root, ".local", "share"),
    XDG_CACHE_HOME: path.join(root, ".cache"),
    TMPDIR: root,
    PATH: process.env.PATH ?? "",
  };
  // Reuse file credentials without importing the user's config, instructions, plugins or history.
  for (const key of ["CODEX_API_KEY", "OPENAI_API_KEY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (!env.CODEX_API_KEY && !env.OPENAI_API_KEY) {
    const auth = path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "auth.json");
    const isolatedAuth = path.join(codexHome, "auth.json");
    try {
      await copyFile(auth, isolatedAuth, constants.COPYFILE_EXCL);
      await chmod(isolatedAuth, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error("Live self-test needs Codex file credentials or a Codex API key.");
    }
  }
  return new CodexSdkAgentRunner({
    cwd,
    ...(provider.model && { model: provider.model }),
    ...(provider.reasoning && { modelReasoningEffort: provider.reasoning as NonNullable<CodexSdkAgentRunnerOptions["modelReasoningEffort"]> }),
    sandboxMode: provider.sandbox,
    approvalPolicy: provider.approval,
    mcp: provider.mcp,
    networkAccessEnabled: provider.networkAccess,
    webSearchEnabled: provider.webSearch,
    agentTimeoutMs: 90_000,
    baseInstructions: "This is a synthetic smoke test. Solve the supplied arithmetic directly. Do not use tools or access files.",
    codexOptions: {
      env,
      config: {
        project_doc_max_bytes: 0,
        features: { shell_tool: false, unified_exec: false, apps: false, plugins: false, memories: false, multi_agent: false, multi_agent_v2: false },
      },
    },
  });
}

/** Exercise the same pause gate and parallel dispatch used by normal workflow runs. */
export async function selfTestCommand(json: boolean): Promise<number> {
  const runId = `wf_${randomUUID()}`;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
  const originalCwd = process.cwd();
  const root = await mkdtemp(path.join(tmpdir(), "codex-workflow-self-test-"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    if (process.env.CODEX_WORKFLOW_CODEX_COMMAND || process.env.CODEX_WORKFLOW_FAKE_AGENT) {
      throw new Error("Unset CODEX_WORKFLOW_CODEX_COMMAND and CODEX_WORKFLOW_FAKE_AGENT to use bundled Codex for self-test.");
    }
    const cwd = path.join(root, "workspace");
    await mkdir(cwd, { mode: 0o700 });
    const runner = await createRunner(root, cwd);
    process.chdir(cwd);
    const control = await openControl(root, runId, interrupt);
    try {
      console.error(`Live self-test ${runId} will make two real Codex calls using synthetic prompts.`);
      if (await controlRun(root, runId, "pause") !== "paused") throw new Error("Could not pause the workflow.");
      let notifyGate: () => void = () => {};
      const reachedGate = new Promise<void>(resolve => { notifyGate = resolve; });
      let passedGate = false;
      const active = new Set<string>();
      const sessions = new Set<string>();
      let peak = 0;
      const workflow = runWorkflow<string[]>(SCRIPT, {
        cwd, runId, runner, signal, strict: true, concurrency: 2, maxAgents: 2, agentMaxAttempts: 1,
        bunPath: "bun",
        async waitUntilRunning(agentSignal) {
          const gate = control.waitUntilRunning(agentSignal);
          notifyGate();
          await gate;
          passedGate = true;
        },
        onProgress(event) {
          if (event.type !== "agent") return;
          if (event.state === "started" && event.sessionId) {
            active.add(event.label);
            sessions.add(event.sessionId);
            peak = Math.max(peak, active.size);
          } else if (event.state === "failed" || event.state === "completed") {
            active.delete(event.label);
          }
        },
      });
      try {
        await Promise.race([reachedGate, workflow]);
        // A paused gate stays pending after the workflow has requested dispatch.
        await setImmediate();
        if (passedGate || active.size) throw new Error("A Codex call started while the workflow was paused.");
        if (await controlRun(root, runId, "continue") !== "running") throw new Error("Could not continue the workflow.");
        const run = await workflow;
        if (run.failures.length) throw new Error(run.failures.map(failure => failure.error).join("\n"));
        if (peak !== 2 || sessions.size !== 2 || run.agentCount !== 2 ||
            run.result[0]?.trim() !== "19" || run.result[1]?.trim() !== "42") {
          throw new Error("Expected two parallel Codex sessions to return the correct answers.");
        }
        const report = { runId, status: "passed", agents: run.agentCount, peakConcurrentAgents: peak, pauseContinue: true };
        console.log(json ? JSON.stringify(report) : `Passed ${runId} with two parallel Codex agents and verified pause/continue.`);
        return 0;
      } finally {
        controller.abort();
        await workflow.catch(() => {});
      }
    } finally {
      await control.close();
    }
  } catch (error) {
    console.error(`Live self-test ${runId} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
}
