import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync, lstatSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile } from "../atomic-file.js";
import { runsDir, workflowDataDir } from "../paths.js";
import type { RunRecord } from "../run-store.js";
import type { RunFlags } from "./commands.js";

export const builtInAskPath = fileURLToPath(new URL("../../workflows/ask.js", import.meta.url));

export function isUltracodeAgentLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 4 && value <= 64;
}

export function projectRoot(cwd: string): string {
  const start = realpathSync(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    // An empty .git left in a shared parent must not merge unrelated projects.
    const marker = path.join(dir, ".git");
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (stat?.isFile() || (stat?.isDirectory() && existsSync(path.join(marker, "HEAD")))) return dir;
    if (dir === path.dirname(dir)) return start;
  }
}

export const PLAN_SIZES = ["small", "medium", "large", "unrestricted"] as const;
export type PlanSize = (typeof PLAN_SIZES)[number];

export function hasUltracodeKeyword(task: string): boolean {
  return /\bultracode\b/i.test(task);
}

interface Preferences {
  enabled: boolean;
  size: PlanSize;
  keyword: boolean;
}

async function readMode(file: string, root: string) {
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    return data?.project === root ? data : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export class ProjectMode {
  readonly root: string;
  private readonly file: string;
  private readonly session: string | undefined;

  constructor(dataDir: string, cwd: string) {
    this.root = projectRoot(cwd);
    const key = createHash("sha256").update(this.root).digest("hex");
    this.file = path.join(dataDir, "modes", key + ".json");
    const runtime = process.env.CODEX_ULTRA_RUNTIME;
    if (runtime && existsSync(path.join(runtime, "project")) &&
        projectRoot(readFileSync(path.join(runtime, "project"), "utf8")) === this.root) {
      this.session = path.join(runtime, "mode.json");
    }
  }

  private async defaults(): Promise<Preferences> {
    const [data, sizing, trigger] = await Promise.all([
      readMode(this.file, this.root),
      readMode(this.file + ".size", this.root),
      readMode(this.file + ".keyword", this.root),
    ]);
    return {
      enabled: data?.enabled === true,
      size: PLAN_SIZES.includes(sizing?.size) ? sizing.size : "medium",
      keyword: trigger?.keyword !== false,
    };
  }

  async settings() {
    const [saved, local] = await Promise.all([
      this.defaults(), this.session ? readMode(this.session, this.root) : undefined,
    ]);
    const session = typeof local?.enabled === "boolean";
    return { ...saved, enabled: session ? Boolean(local.enabled) : saved.enabled, session };
  }

  async read(): Promise<boolean> {
    return (await this.settings()).enabled;
  }

  // Concurrent launcher and panel edits must not overwrite unrelated preferences.
  private write(file: string, patch: Partial<Preferences>): Promise<void> {
    return atomicWriteFile(file, JSON.stringify({ project: this.root, ...patch }) + "\n");
  }

  setSize(size: PlanSize): Promise<void> {
    return this.write(this.file + ".size", { size });
  }

  keywordIgnored(): boolean {
    return !!this.session && existsSync(path.join(path.dirname(this.session), "ignore-keyword"));
  }

  async setKeyword(keyword: boolean): Promise<void> {
    await this.write(this.file + ".keyword", { keyword });
    if (this.session) {
      const marker = path.join(path.dirname(this.session), "keyword-off");
      if (keyword) await rm(marker, { force: true });
      else await atomicWriteFile(marker, "");
    }
  }

  async change(action: "on" | "off" | "toggle", sessionOnly = false): Promise<boolean> {
    const enabled = action === "toggle"
      ? !(sessionOnly ? await this.read() : (await this.defaults()).enabled)
      : action === "on";
    if (sessionOnly) {
      if (!this.session) throw new Error("Session mode requires the codex-ultra launcher.");
      await atomicWriteFile(this.session, JSON.stringify({ project: this.root, enabled }) + "\n");
    } else {
      await this.write(this.file, { enabled });
      if (this.session) await rm(this.session, { force: true });
    }
    return enabled;
  }
}

const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function statusWorkflowName(name: unknown): string {
  if (typeof name !== "string") return "Workflow";
  // The tmux status line accepts format directives. Permit only display text here.
  const text = name.slice(0, 128).replace(/[^\p{L}\p{N}._-]+/gu, " ").trim();
  const chars = [...text];
  return chars.length > 18 ? chars.slice(0, 17).join("") + "…" : text || "Workflow";
}

function recentPath(project: string): string {
  return path.join(workflowDataDir(), "status", createHash("sha256").update(project).digest("hex") + ".json");
}

export async function recordFinish(cwd: string, name: string, state: string, startedAt: number,
  finished: number, agents: number, tokens: number): Promise<void> {
  const at = Date.now();
  await atomicWriteFile(recentPath(projectRoot(cwd)), JSON.stringify({
    name: statusWorkflowName(name), state, at, seconds: Math.floor((at - startedAt) / 1000), finished, agents, tokens,
  }));
}

async function recentProgress(project: string): Promise<string> {
  try {
    const item = JSON.parse(await readFile(recentPath(project), "utf8"));
    const { state, at, seconds, finished, agents, tokens } = item;
    if (!["completed", "partial", "failed", "cancelled"].includes(state) ||
        ![at, seconds, finished, agents, tokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
        finished > agents || Date.now() - at > 60_000 || at > Date.now()) return "";
    const bars = agents ? Math.floor(8 * finished / agents) : 0;
    const meter = agents ? " " + "▰".repeat(bars) + "▱".repeat(8 - bars) + " " + finished + "/" + agents : "";
    return " · " + statusWorkflowName(item.name) + meter + " · " + seconds + "s" +
      (tokens ? " · " + compactTokens.format(tokens).toLowerCase() + " tokens" : "") + " · " + state;
  } catch {
    return "";
  }
}

// Inspect only locked runs. Read live counters through the control socket instead of replaying events.
export async function projectProgress(project: string): Promise<string> {
  const home = workflowDataDir();
  const dir = runsDir(home);
  const locks = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".lock"));
  if (!locks.length) return recentProgress(project);
  const { readRunOverview } = await import("./control.js");
  const runs = await Promise.all(
    locks.map(async (file) => {
      const id = file.slice(0, -5);
      try {
        const record: RunRecord = JSON.parse(await readFile(path.join(dir, id + ".json"), "utf8"));
        if (record.status === "running" && record.cwd && projectRoot(record.cwd) === project) {
          return { record, ...await readRunOverview(home, id) };
        }
      } catch {
        /* The run may have just ended. */
      }
      return undefined;
    }),
  );
  const active = runs.filter(run => run !== undefined).sort((a, b) => b.record.startedAt - a.record.startedAt);
  const latest = active[0];
  if (!latest) return recentProgress(project);
  const counts = { running: 0, paused: 0, cancelling: 0 };
  for (const { state } of active) counts[state]++;
  const states = Object.entries(counts).filter(([, count]) => count).map(([state, count]) => `${count} ${state}`);
  const parts = [states.join(", "), statusWorkflowName(latest.record.name)];
  const { metrics } = latest;
  if (metrics?.agents) {
    const bars = Math.floor(4 * metrics.finished / metrics.agents);
    parts.push(`${"▰".repeat(bars)}${"▱".repeat(4 - bars)} ${metrics.finished}/${metrics.agents}`);
  }
  if (Number.isFinite(latest.record.startedAt)) {
    const seconds = Math.max(0, Math.floor((Date.now() - latest.record.startedAt) / 1000));
    parts.push(seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`);
  }
  if (metrics?.tokens) parts.push(`${compactTokens.format(metrics.tokens).toLowerCase()} tok`);
  return " · " + parts.join(" · ");
}

export async function modeCommand(
  action = "status",
  flags: RunFlags & { short?: boolean; progress?: boolean },
  value?: string,
): Promise<number> {
  const mode = new ProjectMode(workflowDataDir(), flags.cwd ?? process.cwd());
  if (action === "size" && PLAN_SIZES.includes(value as PlanSize)) {
    await mode.setSize(value as PlanSize);
  } else if (action === "keyword" && (value === "on" || value === "off")) {
    await mode.setKeyword(value === "on");
  } else if (action === "session" && (value === "on" || value === "off" || value === "toggle")) {
    await mode.change(value, true);
  } else if (!value && (action === "on" || action === "off" || action === "toggle")) {
    await mode.change(action);
  } else if (action !== "status" || value !== undefined) {
    console.error("Usage: codex-workflow ultracode [on|off|toggle|status|session on|off|toggle|keyword on|off|size small|medium|large|unrestricted]");
    return 2;
  }
  const settings = await mode.settings();
  const { enabled, size, keyword, session } = settings;
  const label = enabled ? "ON" : "OFF";
  if (flags.json) console.log(JSON.stringify({ ...settings, ...(mode.keywordIgnored() && { ignoreKeyword:true }), project: mode.root }));
  else if (flags.short) console.log(label + (flags.progress ? (session ? " · session" : "") + " · " + size + await projectProgress(mode.root) : ""));
  else
    console.log(
      "Ultracode " +
        label +
        " · " +
        mode.root +
        ` · ${session ? "session" : "project"} · ${size} · keyword ${keyword ? "on" : "off"}\n` +
        (enabled
          ? "Ask uses up to six read-only agents by default. Use ask --mode direct for one agent."
          : "Ask uses one read-only agent by default. Use ask --mode ultra for a parallel workflow."),
    );
  return 0;
}

export async function builtInCommand(action: "ask" | "demo", task: string, flags: RunFlags): Promise<number> {
  const demo = action === "demo";
  if (!demo && !task.trim()) {
    process.stderr.write('Usage: codex-workflow ask [--tui] -- "Your task"\n');
    return 2;
  }
  if (flags.config || flags.provider || flags.args) {
    process.stderr.write("Built-in tasks use the bundled read-only config. Use run for custom workflows.\n");
    return 2;
  }
  const base = fileURLToPath(new URL("../../workflows/", import.meta.url));
  const mode = new ProjectMode(workflowDataDir(), flags.cwd ?? process.cwd());
  const settings = await mode.settings();
  const ultra =
    demo ||
    (flags.mode
      ? flags.mode === "ultra"
      : settings.enabled || (settings.keyword && !mode.keywordIgnored() && hasUltracodeKeyword(task)));
  if (demo) process.env.CODEX_WORKFLOW_FAKE_AGENT = "1";
  const maxAgents = Number(flags["max-agents"] ?? 6);
  if (!demo && ultra && !isUltracodeAgentLimit(maxAgents)) {
    console.error("Ultracode questions accept --max-agents from 4 to 64.");
    return 2;
  }
  const { extractTokenBudget } = await import("../budget.js");
  const request = demo || flags.budget ? { task } : extractTokenBudget(task);
  if (!demo && !request.task) {
    console.error("Add a task next to the token budget.");
    return 2;
  }
  const { runCommand } = await import("./commands.js");
  return runCommand(demo ? path.join(base, "demo.js") : builtInAskPath, {
    concurrency: "3",
    "max-agents": demo ? "12" : "6",
    "agent-retries": "0",
    ...("budget" in request && request.budget ? { budget: request.budget } : {}),
    ...flags,
    "no-web": flags["no-web"] ?? !flags.open,
    config: path.join(base, "readonly.config.mjs"),
    args: JSON.stringify({ task: request.task, ultra, design: !!flags.design, maxAgents, size: flags.size ?? settings.size }),
  });
}
