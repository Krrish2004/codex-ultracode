import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EFFORT_LEVELS, type AgentDefinition, type AgentTypeResolver } from "./types.js";

const MAX_DEFINITION_BYTES = 32 * 1024;
const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|\*)$/i;

/** Loads `<name>.md` agent definitions from the project, then the user, `.claude/agents` directory. */
export function agentTypeResolver(cwd: string, homeDir: string = os.homedir()): AgentTypeResolver {
  const dirs = [path.join(cwd, ".claude", "agents"), path.join(homeDir, ".claude", "agents")];
  const cache = new Map<string, Promise<AgentDefinition | undefined>>();
  return (name) => {
    // The name becomes a file name. Role names such as "implement:plan" have no definition file.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) return Promise.resolve(undefined);
    let found = cache.get(name);
    if (!found) cache.set(name, found = load(dirs, name));
    return found;
  };
}

async function load(dirs: string[], name: string): Promise<AgentDefinition | undefined> {
  for (const dir of dirs) {
    let text: string;
    try {
      text = await readFile(path.join(dir, `${name}.md`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (Buffer.byteLength(text) > MAX_DEFINITION_BYTES) throw new Error(`agent definition ${name} exceeds ${MAX_DEFINITION_BYTES} bytes`);
    return parseAgentDefinition(name, text);
  }
  return undefined;
}

export function parseAgentDefinition(name: string, text: string): AgentDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fields = new Map<string, string>();
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (pair) fields.set(pair[1]!, pair[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  const tools = fields.get("tools")?.replace(/[[\]"']/g, "").split(",").map((tool) => tool.trim()).filter(Boolean);
  const model = fields.get("model");
  const effort = fields.get("effort");
  return {
    name,
    instructions: (match?.[2] ?? text).trim(),
    // An explicit tool list without a writing tool is a promise that the agent cannot edit.
    readOnly: tools !== undefined && tools.length > 0 && !tools.some((tool) => WRITE_TOOLS.test(tool)),
    ...(model && model !== "inherit" ? { model } : {}),
    ...(effort && (EFFORT_LEVELS as readonly string[]).includes(effort) ? { effort } : {}),
    hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}
