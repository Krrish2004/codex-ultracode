import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowInputError } from "./errors.js";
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
  const source = text.replace(/^\uFEFF/, "").trimStart();
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(source);
  // Ignoring settings that cannot be read could give a read-only agent write access.
  if (!match && source.startsWith("---")) throw new WorkflowInputError(`agent definition ${name} has settings that could not be read`);
  const fields = parseFrontmatter(name, match?.[1] ?? "");
  const tools = toolList(name, "tools", fields.get("tools"));
  const denied = toolList(name, "disallowedTools", fields.get("disallowedtools"));
  const model = scalar(fields.get("model"));
  const effort = scalar(fields.get("effort"));
  return {
    name,
    instructions: (match ? match[2] ?? "" : source).trim(),
    // A tool list without a writing tool, or a ban on one, is a promise that the agent cannot edit.
    readOnly: (tools !== undefined && !tools.some(canWrite)) || (denied?.some(canWrite) ?? false) ||
      scalar(fields.get("permissionmode")) === "plan",
    ...(model && model !== "inherit" ? { model } : {}),
    ...(effort && (EFFORT_LEVELS as readonly string[]).includes(effort) ? { effort } : {}),
    hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

/** Top-level keys with a plain value, an inline list or an indented list. Other nesting is kept as raw lines. */
function parseFrontmatter(agent: string, source: string): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const pair = /^["']?([A-Za-z][\w-]*)["']?\s*:(?:\s+(.*))?$/.exec(line);
    if (!pair && /^\s*["']?(tools|disallowedTools|permissionMode)["']?\s*:/i.test(line)) {
      throw new WorkflowInputError(`agent definition ${agent} has a setting that could not be read: ${line.trim().slice(0, 80)}`);
    }
    if (pair) {
      current = pair[2]?.trim() ? [pair[2]] : [];
      fields.set(pair[1]!.toLowerCase(), current);
    } else current?.push(line);
  }
  return fields;
}

const unquote = (value: string) => value.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
const scalar = (lines: string[] | undefined) => lines?.length ? unquote(lines[0]!) : undefined;
const canWrite = (tool: string) => WRITE_TOOLS.test(tool.replace(/\(.*$/, ""));

function toolList(agent: string, field: string, lines: string[] | undefined): string[] | undefined {
  if (!lines) return undefined;
  if (lines.length === 1 && /^\s*\[\s*\]\s*(#.*)?$/.test(lines[0]!)) return [];
  const items = lines.flatMap((line) => line.replace(/^\s*-\s+/, "").replace(/\s+#.*$/, "").replace(/[[\]]/g, "").split(/,(?![^(]*\))/))
    .map(unquote).filter(Boolean);
  // Guessing here could give a read-only agent write access.
  if (!items.length || items.some((item) => !/^(\*|[A-Za-z][\w.:*-]*(\(.*\))?)$/.test(item))) {
    throw new WorkflowInputError(`agent definition ${agent} has a "${field}" list that could not be read`);
  }
  return items;
}
