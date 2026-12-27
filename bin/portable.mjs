import { privateNode } from "./runtime/node.mjs";
import { profiles } from "./shells.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const windows = process.platform === "win32";
const suffix = windows ? ".cmd" : "";
const node = windows ? "node.exe" : "node";
const bun = windows ? "bun.exe" : "bun";
const local = join(homedir(), ".local");
const bin = join(local, "bin");
const app = join(local, "share", "codex-dynamic-workflows");
const config = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
const marker = ".portable.json";
const skills = ["ultracode", "codex-dynamic-workflows"];
const env = { ...process.env, CODEX_HOME: config };
const exists = path => !!lstatSync(path, { throwIfNoEntry: false });
const remove = path => rmSync(path, { recursive: true, force: true, maxRetries: 3 });

export function bunTarget(os, arch, musl) {
  if (!["linux", "darwin", "win32"].includes(os) || !["arm64", "x64"].includes(arch)) {
    throw new Error(`Unsupported platform ${os}/${arch}. Use x64 or ARM64 Node on macOS, Linux or Windows.`);
  }
  return "@oven/bun-" + (os === "win32" ? "windows" : os)
    + (arch === "arm64" ? "-aarch64" : "-x64")
    + (os === "linux" && musl ? "-musl" : "") + (arch === "x64" ? "-baseline" : "");
}

function run(cwd, command, args, capture = false, extra = {}) {
  const result = spawnSync(command, args, {
    cwd, env: { ...env, ...extra }, encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
  return result.stdout;
}

function npm(cwd, ...args) {
  // npm_execpath is npm-cli.js under npx. Avoid spawning npm.cmd through a shell.
  const cli = process.env.npm_execpath || (windows
    ? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js") : undefined);
  if (cli) run(cwd, process.execPath, [cli, ...args]);
  else run(cwd, "npm", args);
}

export function build(root, next, stage) {
  const target = bunTarget(process.platform, process.arch,
    process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime);
  console.log("Staging the CLI and viewer for", process.platform, process.arch);
  for (const name of ["bin", "dist", "web", "workflows", "skills", "docs", "examples",
    "package.json", "tsconfig.json", "tsconfig.web.json", "vite.config.ts", "README.md", "LICENSE"]) {
    cpSync(join(root, name), join(next, name), { recursive: true });
  }
  const lock = join(root, "package-lock.json");
  copyFileSync(existsSync(lock) ? lock : join(root, "dist/install-lock.json"), join(next, "package-lock.json"));
  const ci = ["ci", "--include=dev", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund"];
  npm(next, "ci", "--omit=dev", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund");
  const runtime = join(next, "runtime");
  mkdirSync(runtime);
  privateNode(stage,runtime);
  copyFileSync(join(next, "bin/runtime/package.json"), join(runtime, "package.json"));
  copyFileSync(join(next, "bin/runtime/npm-lock.json"), join(runtime, "package-lock.json"));
  npm(runtime, ...ci);
  const binary = join(runtime, "node_modules", target, "bin", bun);
  if (!existsSync(binary)) throw new Error(`npm did not install ${target}. Check optional dependencies.`);
  renameSync(binary, join(runtime, bun));
  remove(join(runtime, "node_modules"));
  if (!windows) chmodSync(join(runtime, bun), 0o755);
  checkPayload(next, stage);
}

function checkPayload(next,stage) {
  const check = join(stage, "check");
  mkdirSync(check);
  run(next, join(next,"runtime",node), ["node_modules/@openai/codex/bin/codex.js", "--version"], false, { CODEX_HOME: check });
  const demo = JSON.parse(run(next, join(next,"runtime",node), ["bin/portable-cli.mjs", "demo", "--json"],
    true, { CODEX_WORKFLOW_HOME: check, CODEX_HOME: check }));
  if (demo.status !== "completed" || demo.stats.agentCount !== 5 || demo.stats.failures.length) {
    throw new Error("Offline workflow check failed");
  }
}

function fingerprint(path) {
  const info = lstatSync(path);
  if (info.isDirectory()) return readdirSync(path).sort().map(name => [name, fingerprint(join(path, name))]);
  if (!info.isFile()) throw new Error(`Unexpected link or special file at ${path}`);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function launcher(script) {
  const executable = join(app,"runtime",node);
  if (windows) return '@echo off\r\n"' + executable.replaceAll("%","%%") + '" "' + join(app,script).replaceAll("%","%%") + '" %*\r\n';
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return '#!/bin/sh\nexec ' + quote(executable) + " " + quote(join(app, script)) + ' "$@"\n';
}

const scripts = {
  "codex-workflow":"bin/portable-cli.mjs", "codex":"bin/session.mjs",
  "codex-ultra":"bin/session.mjs","codex-stock":"node_modules/@openai/codex/bin/codex.js",
  "codex-ultracode":"bin/codex-ultracode.mjs",
};
function commands(next) {
  const dir = join(next,"commands");
  remove(dir);
  mkdirSync(dir);
  for (const [key,script] of Object.entries(scripts))
    writeFileSync(join(dir,key+suffix), launcher(script), {mode:0o755});
  if (windows && existsSync(join(next,"runtime","codex-workflow.exe"))) copyFileSync(join(next,"runtime","codex-workflow.exe"), join(dir,"codex-workflow.exe"));
  for (const shell of windows ? ["powershell"] : ["bash","fish","zsh"]) {
    const text = run(next,join(next,"runtime",node),[scripts["codex-stock"],"completion",shell],true,
      {CODEX_HOME:join(dirname(next),"check")});
    writeFileSync(join(dir,"codex."+(windows ? "ps1" : shell)),text);
  }
}

function configure(action) {
  run(app, join(app, "runtime", bun), ["--no-env-file", "bin/configure.mjs", action]);
}

export function portable(root, action, payload) {
  const uninstall = action === "uninstall";
  const statePath = join(app, marker);
  const parent = dirname(app);
  mkdirSync(parent, { recursive: true });
  const lock = join(parent, ".ultracode-installing");
  mkdirSync(lock);
  try {
    if (exists(app) && (!lstatSync(app).isDirectory() || !existsSync(statePath))) {
      throw new Error(`Unmanaged installation at ${app}. Move it aside before setup.`);
    }
    const previous = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
    if (previous && previous.config !== config) throw new Error("Use the original CODEX_HOME");
    if (!previous && uninstall) return console.log("No portable installation found.");
    const rollback = action === "rollback";
    const prior = join(parent,".ultracode-previous");
    if (rollback && (!previous || !existsSync(join(prior,marker)))) throw Error("No installed rollback version");
    const owned = previous?.links ?? (previous
      ? ["codex-workflow", ...(previous.codex ? ["codex"] : [])]
      : Object.keys(scripts).filter(key=>!exists(join(bin,key+suffix))));
    if (!Array.isArray(owned) || owned.some(key=>!Object.hasOwn(scripts,key))) throw Error("Invalid managed command list");
    if (!owned.includes("codex-workflow")) env.CODEX_ULTRA_MANAGED_MCP="1";
    if (!uninstall && exists(prior) && !existsSync(join(prior,marker))) throw Error("Unmanaged backup at "+prior);
    if (rollback && !existsSync(join(prior,"runtime",node))) throw Error("Previous installation requires a legacy installer");
    const targets = [
      ...skills.map(name => join(config, "skills", name)),
      ...owned.map(name => join(bin, name + suffix)),
    ];
    for (const path of targets) {
      if (exists(path) && JSON.stringify(previous?.files[path]) !== JSON.stringify(fingerprint(path))) {
        throw new Error(`Existing or modified file at ${path}. Move it aside before retrying.`);
      }
    }

    const stage = mkdtempSync(join(parent, ".ultra-"));
    const next = join(stage, "app");
    const backups = [];
    const created = [];
    let cleanup = true;
    const changes = [];
    try {
      if (!uninstall) {
        if (rollback || payload) {
          cpSync(rollback ? prior : payload,next,{recursive:true,verbatimSymlinks:true});
          checkPayload(next,stage);
        } else build(root,next,stage);
        commands(next);
      }
      // Keep backups on the same volume as each original, including custom CODEX_HOME.
      for (const path of [...targets, ...(uninstall ? [] : [app])]) {
        if (!exists(path)) continue;
        const backup = path + ".old-" + randomUUID();
        renameSync(path, backup);
        backups.push([path, backup]);
      }
      if (uninstall) {
        if (previous.profiles) profiles(true, previous.profiles, changes);
        configure("uninstall");
      } else {
        renameSync(next, app);
        created.push(app);
        mkdirSync(bin, { recursive: true });
        mkdirSync(join(config, "skills"), { recursive: true });
        for (const name of skills) {
          const dest = join(config, "skills", name);
          created.push(dest);
          cpSync(join(app, "skills", name), dest, { recursive: true });
        }
        for (const name of owned) {
          const script = scripts[name];
          const dest = join(bin, name + suffix);
          writeFileSync(dest, launcher(script), { mode: 0o755, flag: "wx" });
          created.push(dest);
        }
        const files = Object.fromEntries(targets.map(path => [path, fingerprint(path)]));
        const profileState = profiles(false,previous?.profiles,changes);
        writeFileSync(statePath, JSON.stringify({config,links:owned,files,profiles:profileState}));
        configure("install");
      }
    } catch (error) {
      cleanup = false;
      for (const undo of changes.reverse()) { try { undo(); } catch (e) { console.error(e.message); } }
      for (const path of created.reverse()) remove(path);
      for (const [path, backup] of backups.reverse()) renameSync(backup, path);
      cleanup = true;
      throw error;
    } finally {
      if (cleanup) remove(stage);
    }
    for (const [dest,backup] of backups) {
      if (dest === app) {
        if (exists(prior) && existsSync(join(prior,marker))) remove(prior);
        renameSync(backup,prior);
      } else remove(backup);
    }
    if (uninstall) {
      remove(app);
      if (existsSync(join(prior,marker))) remove(prior);
      console.log("Removed Codex Ultracode.");
    } else {
      const integrated = existsSync(join(app,"native","bin",windows?"codex.exe":"codex"));
      if (!integrated) console.warn("Development package only. Native panel and slash completion are unavailable.");
      console.log("Installed. Open a fresh terminal and run codex." + (integrated?" Type /workflows and press d for the demo.":""));
    }
  } finally {
    remove(lock);
  }
}
