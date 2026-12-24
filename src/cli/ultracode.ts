import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile } from "../atomic-file.js";
import { runsDir, workflowDataDir } from "../paths.js";
import type { RunFlags } from "./commands.js";

export const builtInAskPath = fileURLToPath(new URL("../../workflows/ask.js", import.meta.url));

export function isUltracodeAgentLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 4 && value <= 64;
}

export function projectRoot(cwd: string): string {
  const start = realpathSync(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    if (dir === path.dirname(dir)) return start;
  }
}

export class ProjectMode {
  readonly root: string;
  private readonly file: string;
  constructor(dataDir: string, cwd: string) {
    this.root = projectRoot(cwd);
    const key = createHash("sha256").update(this.root).digest("hex");
    this.file = path.join(dataDir, "modes", key + ".json");
  }

  async read(): Promise<boolean> {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      return data?.project === this.root && data.enabled === true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  async change(action: "on" | "off" | "toggle"): Promise<boolean> {
    const enabled = action === "toggle" ? !(await this.read()) : action === "on";
    await atomicWriteFile(this.file, JSON.stringify({ project: this.root, enabled }) + "\n");
    return enabled;
  }
}

// Only inspect locked runs for the tmux status bar. Never include user-supplied text.
async function projectProgress(project: string): Promise<string> {
  const home = workflowDataDir();
  const dir = runsDir(home);
  const locks = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".lock"));
  if (!locks.length) return "";
  const { controlRun } = await import("./control.js");
  const states = await Promise.all(
    locks.map(async (file) => {
      const id = file.slice(0, -5);
      try {
        const record = JSON.parse(await readFile(path.join(dir, id + ".json"), "utf8"));
        if (record.status === "running" && record.cwd && projectRoot(record.cwd) === project) {
          return await controlRun(home, id, "status");
        }
      } catch {
        /* The run may have just ended. */
      }
      return undefined;
    }),
  );
  return ["running", "paused", "cancelling"]
    .map((state) => {
      const count = states.filter((s) => s === state).length;
      return count ? "  ·  " + count + " " + state : "";
    })
    .join("");
}

export async function modeCommand(
  action = "status",
  flags: RunFlags & { short?: boolean; progress?: boolean },
): Promise<number> {
  if (action !== "on" && action !== "off" && action !== "toggle" && action !== "status") {
    process.stderr.write("Usage: codex-workflow ultracode [on|off|toggle|status]\n");
    return 2;
  }
  const mode = new ProjectMode(workflowDataDir(), flags.cwd ?? process.cwd());
  const enabled = action === "status" ? await mode.read() : await mode.change(action);
  const label = enabled ? "ON" : "OFF";
  if (flags.json) console.log(JSON.stringify({ enabled, project: mode.root }));
  else if (flags.short) console.log(label + (flags.progress ? await projectProgress(mode.root) : ""));
  else
    console.log(
      "Ultracode " +
        label +
        " · " +
        mode.root +
        "\n" +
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
  const ultra =
    demo ||
    (flags.mode
      ? flags.mode === "ultra"
      : await new ProjectMode(workflowDataDir(), flags.cwd ?? process.cwd()).read());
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
    args: JSON.stringify({ task: request.task, ultra, design: !!flags.design, maxAgents, size:flags.size ?? "medium" }),
  });
}
