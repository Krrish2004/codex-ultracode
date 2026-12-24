import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WorkflowInputError } from "../errors.js";
import type { SandboxLevel, WorkflowAgentCall } from "../types.js";

const exec = promisify(execFile);
const LIST_TIMEOUT_MS = 30_000;
const LEVELS: readonly SandboxLevel[] = ["read-only", "workspace-write", "danger-full-access"];
/** This project's own MCP server. Agents never get it, so a workflow cannot start more workflows. */
export const OWN_MCP_SERVER = "codex-workflow";

/** The stricter of the provider's sandbox and everything the call asks for. */
export function narrowSandbox(provider: SandboxLevel, call: WorkflowAgentCall): SandboxLevel {
  const asked = call.options.access?.sandbox;
  if (asked !== undefined && !LEVELS.includes(asked)) {
    throw new WorkflowInputError(`access.sandbox must be one of ${LEVELS.join(", ")}`);
  }
  // Codex can only cut off the network inside a sandbox, so full access has to give way.
  const offline = call.options.access?.network === false ? ["workspace-write" as const] : [];
  const levels = [provider, ...offline, ...(asked ? [asked] : []), ...(call.definition?.readOnly ? ["read-only" as const] : [])];
  return LEVELS[Math.min(...levels.map((level) => LEVELS.indexOf(level)))]!;
}

export interface McpServers {
  /** Servers from Codex's own configuration. Each can be switched off by name. */
  configured: string[];
  /** Servers added by plugins and apps. They can only be switched off together. */
  bundled: string[];
  /** Servers that start this project, whatever they are called. */
  own?: string[];
}

interface ListedServer { name: string; transport?: { command?: unknown; args?: unknown } }
const OWN_PROGRAM = /(^|[\\/])(codex-workflow(\.\w+)?$|codex-dynamic-workflows[^\\/]*[\\/])/;
const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const WITHOUT_BUNDLED = ["features.plugins=false", "features.apps=false"];

/** Asks Codex itself, so project config, plugins and every TOML form are covered. Makes no model call. */
export async function listMcpServers(command: string, cwd: string, env: NodeJS.ProcessEnv, overrides: string[] = []): Promise<McpServers> {
  const own = new Set<string>();
  const list = async (extra: string[]): Promise<string[]> => {
    const { stdout } = await exec(command, ["mcp", "list", "--json", ...[...overrides, ...extra].flatMap((value) => ["-c", value])], {
      cwd, env, timeout: LIST_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    });
    const servers: unknown = JSON.parse(stdout);
    if (!Array.isArray(servers) || !servers.every((server) => typeof server?.name === "string")) throw new Error("unexpected output from codex mcp list");
    return servers.map((server: ListedServer) => {
      const { command: program, args } = server.transport ?? {};
      if ([program, ...(Array.isArray(args) ? args : [])].some((part) => typeof part === "string" && OWN_PROGRAM.test(part))) own.add(server.name);
      return server.name;
    });
  };
  try {
    const [all, configured] = await Promise.all([list([]), list(WITHOUT_BUNDLED)]);
    return { configured, bundled: all.filter((name) => !configured.includes(name)), own: [...own] };
  } catch (error) {
    // The original message repeats the command line, which can hold secrets from the config.
    const { code } = error as { code?: unknown };
    throw new Error(`Codex could not list its MCP servers${code === undefined ? "" : ` (${String(code)})`}. Check that \`codex mcp list --json\` works in ${cwd}`);
  }
}

/** Codex config overrides that leave only the servers every rule allows. */
export function mcpOverrides(servers: McpServers, ...rules: (boolean | string[] | undefined)[]): string[] {
  const known = [...servers.configured, ...servers.bundled];
  for (const rule of rules) {
    const unknown = Array.isArray(rule) ? rule.filter((name) => !known.includes(name)) : [];
    if (unknown.length) throw new WorkflowInputError(`unknown MCP server: ${unknown.join(", ")}`);
  }
  const allowed = (name: string) => name !== OWN_MCP_SERVER && !servers.own?.includes(name) &&
    rules.every((rule) => rule === undefined || rule === true || (Array.isArray(rule) && rule.includes(name)));
  const denied = servers.configured.filter((name) => !allowed(name));
  const quoted = denied.filter((name) => !BARE_KEY.test(name)).map((name) => `${JSON.stringify(name)}={enabled=false}`);
  // Codex rejects quoted names in a dotted key. The table must come first, because it replaces earlier entries.
  const off = [
    ...(quoted.length ? [`mcp_servers={${quoted.join(",")}}`] : []),
    ...denied.filter((name) => BARE_KEY.test(name)).map((name) => `mcp_servers.${name}.enabled=false`),
  ];
  if (!isMcpRestricted(...rules)) return off;
  const kept = servers.bundled.filter(allowed);
  if (kept.length && kept.length < servers.bundled.length) {
    throw new WorkflowInputError(`Codex can only switch plugin MCP servers off together. Allow all of these or none: ${servers.bundled.join(", ")}`);
  }
  return kept.length ? off : [...off, ...WITHOUT_BUNDLED];
}

export function isMcpRestricted(...rules: (boolean | string[] | undefined)[]): boolean {
  return rules.some((rule) => rule !== undefined && rule !== true);
}
