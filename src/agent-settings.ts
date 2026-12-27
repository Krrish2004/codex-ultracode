import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile } from "./atomic-file.js";
import { projectRoot, sessionPath } from "./cli/ultracode.js";
import { WorkflowInputError } from "./errors.js";
import { workflowDataDir } from "./paths.js";
import type { WorkflowAgentOptions } from "./types.js";

export const DEFAULT_AUTO_COMPACT_TOKENS = 400_000;
export const MODELS = [
  "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol",
  "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type Effort = (typeof EFFORTS)[number] | "minimal";
export interface AgentChoice { model?: string; effort?: Effort }
export interface AgentSettings {
  all?: AgentChoice;
  agents?: Record<string, AgentChoice>;
  /** Automatic compaction threshold for Codex workflow agents. */
  autoCompactTokens?: number;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkflowInputError("Expected an agent settings object.");
  }
  return value as Record<string, unknown>;
}

export function supportsEffort(model: string | undefined, effort: Effort): boolean {
  if (!model || !MODELS.some(id => id === model)) return true;
  if (effort === "persistent") return model === "gpt-6.3-astra";
  if (effort === "ultra") return !model.endsWith("-luna");
  return effort !== "minimal";
}

function parseChoice(value: unknown): AgentChoice {
  const choice = object(value);
  const { model, effort } = choice;
  if (Object.keys(choice).some(key => key !== "model" && key !== "effort")) throw new WorkflowInputError("Use only model and effort.");
  if (model !== undefined && (typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model))) {
    throw new WorkflowInputError("Invalid model identifier.");
  }
  if (effort !== undefined && effort !== "minimal" && !EFFORTS.some(level => level === effort)) {
    throw new WorkflowInputError("Invalid effort. Choose " + EFFORTS.join(", ") + ".");
  }
  if (effort !== undefined && !supportsEffort(model, effort as Effort)) {
    throw new WorkflowInputError(String(model) + " does not support " + effort + " effort.");
  }
  return choice as AgentChoice;
}

export function parseAgentSettings(value: unknown): AgentSettings {
  const data = object(value);
  if (Object.keys(data).some(key => key !== "all" && key !== "agents" && key !== "autoCompactTokens")) {
    throw new WorkflowInputError("Supported agent settings are all, agents and autoCompactTokens.");
  }
  const result: AgentSettings = {};
  const autoCompactTokens = parseAutoCompactTokens(data.autoCompactTokens);
  if (autoCompactTokens !== undefined) result.autoCompactTokens = autoCompactTokens;
  if (data.all !== undefined) result.all = parseChoice(data.all);
  if (data.agents !== undefined) {
    result.agents = {};
    for (const [selector, choice] of Object.entries(object(data.agents))) {
      if (!/^(?:[1-9]\d{0,8}|(?:phase|label):[^\x00-\x1f\x7f]{1,256})$/u.test(selector)) {
        throw new WorkflowInputError("Select an agent by positive index, phase:NAME or label:NAME.");
      }
      const patch = parseChoice(choice);
      parseChoice({ ...result.all, ...patch });
      result.agents[selector] = patch;
    }
  }
  return result;
}

export function parseAutoCompactTokens(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new WorkflowInputError("autoCompactTokens must be a positive safe integer.");
  }
  return value;
}

export function resolveAgentSettings(settings: AgentSettings | undefined, index: number, options: WorkflowAgentOptions): AgentChoice {
  const by = settings?.agents;
  const choice = {
    ...settings?.all,
    ...(options.phase ? by?.["phase:" + options.phase] : undefined),
    ...(options.label ? by?.["label:" + options.label] : undefined),
    ...by?.[String(index)],
  };
  return parseChoice(choice);
}

function settingsPath(cwd: string): string {
  const key = createHash("sha256").update(projectRoot(cwd)).digest("hex");
  return path.join(workflowDataDir(), "agent-settings", key + ".json");
}

export function hasLaunchSession(cwd: string): boolean {
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  if (!runtime) return false;
  const project = path.join(runtime, "project");
  return existsSync(project) && projectRoot(readFileSync(project, "utf8")) === projectRoot(cwd);
}

function sessionFile(cwd: string): string | undefined {
  return hasLaunchSession(cwd) ? sessionPath(process.env.CODEX_ULTRA_RUNTIME!, "session-agent-settings") : undefined;
}

async function readFileSettings(file: string): Promise<AgentSettings | undefined> {
  try {
    return parseAgentSettings(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readAgentSettings(cwd: string, projectOnly = false): Promise<AgentSettings> {
  const session = sessionFile(cwd);
  const local = session && !projectOnly ? await readFileSettings(session) : undefined;
  const project = await readFileSettings(settingsPath(cwd)) ?? {};
  if (!local) return project;
  // Session choices concern model routing. Compaction follows the project across sessions.
  delete local.autoCompactTokens;
  if (project.autoCompactTokens !== undefined) local.autoCompactTokens = project.autoCompactTokens;
  return local;
}

export async function setAutoCompactTokens(cwd: string, tokens: number | undefined): Promise<void> {
  const settings = await readAgentSettings(cwd, true);
  if (tokens === undefined) delete settings.autoCompactTokens;
  else settings.autoCompactTokens = tokens;
  await atomicWriteFile(settingsPath(cwd), JSON.stringify(parseAgentSettings(settings)) + "\n");
}

export async function writeAgentSettings(cwd: string, settings: AgentSettings, sessionOnly = false): Promise<void> {
  const session = sessionFile(cwd);
  if (sessionOnly && !session) throw new WorkflowInputError("Session settings require the codex-ultra launcher.");
  await atomicWriteFile(sessionOnly ? session! : settingsPath(cwd), JSON.stringify(parseAgentSettings(settings)) + "\n");
  if (!sessionOnly && session) await rm(session, { force: true });
}

// Replacing model choices must not reset a saved context threshold.
export function withProjectCompaction(saved: AgentSettings, replacement?: AgentSettings): AgentSettings {
  if (!replacement) return saved;
  if (replacement.autoCompactTokens !== undefined || saved.autoCompactTokens === undefined) return replacement;
  return { ...replacement, autoCompactTokens: saved.autoCompactTokens };
}
