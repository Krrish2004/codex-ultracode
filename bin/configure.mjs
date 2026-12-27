#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const action = process.argv[2];
if (process.argv.length !== 3 || !["install", "uninstall", "check"].includes(action)) {
  console.error("Usage: node bin/configure.mjs install|uninstall|check");
  process.exit(2);
}

const configHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));

// Bun is already required by codex-workflow. Validate edits against its TOML parser.
if (!globalThis.Bun) {
  const script = fileURLToPath(import.meta.url);
  const result = spawnSync("bun", ["--no-env-file", script, action], {
    cwd: dirname(script),
    env: { ...process.env, CODEX_HOME: configHome },
    stdio: "inherit",
  });
  if (result.error) console.error(`Cannot start Bun: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

const configPath = join(configHome, "config.toml");
const serverName = "codex-workflow";
// Start Node directly on Windows. MCP clients cannot exec a .cmd shim.
const command = process.platform === "win32" ? join(homedir(), ".local", "share", "codex-dynamic-workflows", "runtime", "node.exe") : process.env.CODEX_ULTRA_MANAGED_MCP === "1" ? join(homedir(), ".local", "share", "codex-dynamic-workflows", "commands", serverName) : join(homedir(), ".local", "bin", serverName);
const args = process.platform === "win32"
  ? [join(homedir(), ".local", "share", "codex-dynamic-workflows", "bin", "portable-cli.mjs"), "mcp"]
  : ["mcp"];
const server = { command, args };
const provider = { server: serverName, tool: "workflow_footer" };
const marker = " # Managed by codex-workflow configure";
const serverHeader = `[mcp_servers.${serverName}]${marker}`;
const serverLines = [`command = ${JSON.stringify(command)}${marker}`, `args = ${JSON.stringify(args)}${marker}`];
const tuiHeader = `[tui]${marker}`;
const providerLine = `status_line_provider = { server = "${serverName}", tool = "workflow_footer" }${marker}`;
const dottedProviderLine = `tui.${providerLine}`;

function append(source, lines, newline) {
  const separator = source && !source.endsWith("\n") ? newline : "";
  return `${source}${separator}${lines.join(newline)}${newline}`;
}

function parsesAs(source, expected) {
  try {
    return isDeepStrictEqual(Bun.TOML.parse(source), expected);
  } catch {
    return false;
  }
}

function installProvider(source, config, newline) {
  const expected = { ...config, tui: { ...config.tui, status_line_provider: provider } };
  const candidates = [append(source, [tuiHeader, providerLine], newline)];
  const headers = /^[ \t]*\[[ \t]*(?:tui|"tui"|'tui')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm;
  for (const match of source.matchAll(headers)) {
    const end = match.index + match[0].length;
    candidates.push(append(source.slice(0, end), [providerLine], newline) + source.slice(end));
  }
  candidates.push(dottedProviderLine + newline + source);
  const installed = candidates.find((candidate) => parsesAs(candidate, expected));
  if (installed === undefined) throw new Error("Cannot safely extend the existing tui configuration");
  return installed;
}

function install(source, config, newline) {
  const existingServer = config.mcp_servers?.[serverName];
  const existingProvider = config.tui?.status_line_provider;
  if (existingServer !== undefined && !hasServer(config)) {
    throw new Error(`Existing mcp_servers.${serverName} has a different command, arguments, or transport`);
  }
  if (existingProvider !== undefined && !isDeepStrictEqual(existingProvider, provider)) {
    throw new Error("Existing tui.status_line_provider belongs to a different provider");
  }
  let updated = existingProvider === undefined ? installProvider(source, config, newline) : source;
  if (existingServer === undefined) {
    const expected = Bun.TOML.parse(updated);
    expected.mcp_servers = { ...expected.mcp_servers, [serverName]: server };
    updated = append(updated, [serverHeader, ...serverLines], newline);
    if (!parsesAs(updated, expected)) throw new Error("Cannot safely extend the existing mcp_servers configuration");
  }
  return updated;
}

function removeOwnedLines(source, lines, expected) {
  const sourceLines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (let index = 0; index <= sourceLines.length - lines.length; index += 1) {
    const matched = new Set();
    for (let cursor = index; cursor < sourceLines.length && matched.size < lines.length; cursor += 1) {
      const candidate = sourceLines[cursor].replace(/\r?\n$/, "");
      if (candidate === lines[matched.size]) matched.add(cursor);
      else if (matched.size === 0 || !/^[ \t]*(?:#.*)?$/.test(candidate)) break;
    }
    if (matched.size !== lines.length) continue;
    const removed = sourceLines.filter((_, cursor) => !matched.has(cursor)).join("");
    if (parsesAs(removed, expected)) return removed;
  }
  return source;
}

function uninstall(source, config) {
  let updated = source;
  if (isDeepStrictEqual(config.mcp_servers?.[serverName], server)) {
    const { [serverName]: removed, ...servers } = config.mcp_servers;
    const expected = { ...config, mcp_servers: servers };
    if (Object.keys(servers).length === 0) delete expected.mcp_servers;
    updated = removeOwnedLines(updated, [serverHeader, ...serverLines], expected);
    if (updated === source && !expected.mcp_servers) {
      updated = removeOwnedLines(updated, [serverHeader, ...serverLines], { ...expected, mcp_servers: {} });
    }
  }
  if (isDeepStrictEqual(config.tui?.status_line_provider, provider)) {
    const { status_line_provider: removed, ...tui } = config.tui;
    const expected = { ...Bun.TOML.parse(updated), tui };
    if (Object.keys(tui).length === 0) {
      const { tui: empty, ...withoutTui } = expected;
      updated = removeOwnedLines(updated, [tuiHeader, providerLine], withoutTui);
      updated = removeOwnedLines(updated, [dottedProviderLine], withoutTui);
    }
    updated = removeOwnedLines(updated, [providerLine], expected);
    updated = removeOwnedLines(updated, [dottedProviderLine], expected);
  }
  return updated;
}

function hasServer(config) {
  const existing = config.mcp_servers?.[serverName];
  return (existing?.command === command || existing?.command === serverName)
    && isDeepStrictEqual(existing.args, server.args) && existing.enabled !== false && existing.url === undefined;
}

function readConfig() {
  try {
    lstatSync(configPath);
  } catch (error) {
    if (error.code === "ENOENT") return { path: configPath, source: "", mode: 0o600, exists: false };
    throw error;
  }
  const path = realpathSync(configPath);
  const stats = statSync(path);
  if (!stats.isFile()) throw new Error(`${configPath} must be a regular file`);
  return { path, source: readFileSync(path, "utf8"), mode: stats.mode & 0o777, exists: true };
}

function saveConfig(original, updated) {
  mkdirSync(dirname(original.path), { mode: 0o700, recursive: true });
  const temporaryDir = mkdtempSync(`${original.path}.codex-workflow.`);
  const temporary = join(temporaryDir, "config.toml");
  try {
    writeFileSync(temporary, updated, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, original.mode);
    const current = readConfig();
    if (current.path !== original.path || current.source !== original.source || current.exists !== original.exists) {
      throw new Error(`${configPath} changed during configuration. Retry against the current file.`);
    }
    if (original.exists) {
      const backup = `${original.path}.codex-workflow.${randomUUID()}.bak`;
      writeFileSync(backup, original.source, { mode: 0o600, flag: "wx" });
      console.log(`Backup saved to ${backup}`);
    }
    renameSync(temporary, original.path);
  } finally {
    rmSync(temporaryDir, { force: true, recursive: true });
  }
}

try {
  const original = readConfig();
  let config;
  try {
    config = Bun.TOML.parse(original.source);
  } catch {
    throw new Error(`${configPath} contains invalid TOML`);
  }
  if (action === "check") {
    if (!hasServer(config) || !isDeepStrictEqual(config.tui?.status_line_provider, provider)) {
      throw new Error(`Codex workflow MCP and status line are not configured in ${configPath}`);
    }
    console.log(`Codex workflow MCP and status line are configured in ${configPath}`);
  } else {
    const newline = original.source.includes("\r\n") ? "\r\n" : "\n";
    const updated = action === "install" ? install(original.source, config, newline) : uninstall(original.source, config);
    if (updated !== original.source) saveConfig(original, updated);
    console.log(updated === original.source ? `No changes needed in ${configPath}` : `Updated ${configPath}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
