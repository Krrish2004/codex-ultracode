import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowInputError } from "../errors.js";
import type { SandboxLevel, WorkflowAgentCall } from "../types.js";

const LEVELS: readonly SandboxLevel[] = ["read-only", "workspace-write", "danger-full-access"];
/** This project's own MCP server. Agents never get it, so a workflow cannot start more workflows. */
export const OWN_MCP_SERVER = "codex-workflow";

/** The stricter of the provider's sandbox and everything the call asks for. */
export function narrowSandbox(provider: SandboxLevel, call: WorkflowAgentCall): SandboxLevel {
  const asked = call.options.access?.sandbox;
  if (asked !== undefined && !LEVELS.includes(asked)) {
    throw new WorkflowInputError(`access.sandbox must be one of ${LEVELS.join(", ")}`);
  }
  const levels = [provider, ...(asked ? [asked] : []), ...(call.definition?.readOnly ? ["read-only" as const] : [])];
  return LEVELS[Math.min(...levels.map((level) => LEVELS.indexOf(level)))]!;
}

/** Server names declared in Codex's config. Servers that plugins add are not listed there. */
export async function configuredMcpServers(codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path.join(codexHome, "config.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const names = [...text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))/gm)].map((match) => (match[1] ?? match[2])!);
  return [...new Set(names)];
}

/** Which configured servers to switch off, given the provider's rule and the call's rule. */
export function disabledMcpServers(configured: string[], ...rules: (boolean | string[] | undefined)[]): string[] {
  const allowed = (name: string) => name !== OWN_MCP_SERVER &&
    rules.every((rule) => rule === undefined || rule === true || (Array.isArray(rule) && rule.includes(name)));
  for (const rule of rules) {
    const unknown = Array.isArray(rule) ? rule.filter((name) => !configured.includes(name)) : [];
    if (unknown.length) throw new WorkflowInputError(`unknown MCP server: ${unknown.join(", ")}`);
  }
  return configured.filter((name) => !allowed(name));
}
