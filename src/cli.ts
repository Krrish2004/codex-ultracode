#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_AUTO_COMPACT_TOKENS, setAutoCompactTokens, parseAgentSettings, readAgentSettings, writeAgentSettings } from "./agent-settings.js";
import type { RunFlags } from "./cli/commands.js";
import { workflowDataDir } from "./paths.js";
import { builtInCommand, modeCommand, PLAN_SIZES, projectRoot, workflowLane } from "./cli/ultracode.js";

const OPTIONS = {
  "agent-settings": { type: "string" },
  user: { type: "boolean" },
  snapshot: { type: "boolean" },
  strict: { type: "boolean" },
  detach: { type: "boolean" },
  timeout: { type: "string" },
  run: { type: "boolean" },
  rounds: { type: "string" },
  kind: { type: "string" },
  source: { type: "string" },
  confidence: { type: "string" },
  replaces: { type: "string" },
  after: { type: "string" },
  detail: { type: "string" },
  owner: { type: "string" },
  evidence: { type: "string" },
  "allow-scripts": { type: "boolean" },
  "allow-write": { type: "boolean" },
  "allow-checks": { type: "boolean" },
  size: { type: "string" },
  check: { type: "string" },
  fullscreen: { type: "boolean" },
  lane: { type: "boolean" },
  tui: { type: "boolean" },
  short: { type: "boolean" },
  progress: { type: "boolean" },
  live: { type: "boolean" },
  design: { type: "boolean" },
  mode: { type: "string" },
  args: { type: "string" },
  config: { type: "string" },
  provider: { type: "string" },
  concurrency: { type: "string" },
  budget: { type: "string" },
  "max-agents": { type: "string" },
  "agent-retries": { type: "string" },
  "agent-timeout": { type: "string" },
  cwd: { type: "string" },
  bun: { type: "string" },
  "idle-timeout": { type: "string" },
  json: { type: "boolean" },
  quiet: { type: "boolean" },
  "no-progress": { type: "boolean" },
  port: { type: "string" },
  open: { type: "boolean" },
  "no-open": { type: "boolean" },
  "no-web": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

const HELP = `codex-workflow — run Claude-compatible dynamic workflows, backed by Codex, Gemini CLI, or pi.

Usage:
  codex-workflow effort                   Adjust workflow effort and toggle Ultracode
  codex-workflow config                   Manage workflow settings
  codex-workflow agents compact [N|default]   Inspect or set automatic context compaction
  codex-workflow agents [show|set|reset]  Project model and effort rules
  codex-workflow tui [runId | --lane] [--fullscreen]  Inline workflow panel or full dashboard
  codex-workflow demo [--json]             Offline demo with five simulated agents
  codex-workflow self-test --live [--json]  Test parallel Codex agents and pause/continue with synthetic input
  codex-workflow ultracode [on|off|status|toggle]   Set automatic planning for this project
  codex-workflow ultracode session on|off|toggle    Override only this launcher session
  codex-workflow ultracode keyword on|off           Allow one-turn keyword activation
  codex-workflow ultracode size <size>              Save the project planning guideline
  codex-workflow ask [--mode direct|ultra] [--tui] -- "task"
                                           Ask one read-only agent or run a verified parallel workflow
  codex-workflow pause|continue|cancel <runId>     Control a live run (pause holds new calls)
  codex-workflow stop-agent|restart-agent <runId> <index>   Control one active agent
  codex-workflow save <runId> <name> [--user]   Save a script for project or user reuse
  codex-workflow implement [--design] [--check '["npm","test"]'] [--max-agents N] -- "task"
                                           Prepare a reviewed Git patch (default 6 agents)
  codex-workflow compose [--run] -- "task" Write a workflow script for a task, and optionally run it read-only
  codex-workflow wait <runId> [--timeout SECONDS]   Wait for a background run and print its result
  codex-workflow board [query]             Search shared findings and decisions for this project
  codex-workflow board add --source WHERE [--kind decision] [--confidence 0.8] [--replaces ID] -- "text"
  codex-workflow tasks                     List this project's task queue
  codex-workflow tasks add [--check '["npm","test"]'] [--after 1,2] -- "title"
  codex-workflow tasks claim [ID] | complete <token> | release <token> | approve <ID> | reopen <ID>
  codex-workflow mcp [--allow-scripts] [--allow-write] [--allow-checks]   Serve workflows and the board over MCP
  codex-workflow bench [--rounds N]        Compare fresh, shared and forked context using real agents
  codex-workflow apply <runId>              Apply a reviewed patch to the unchanged checkout
  codex-ultra                              Launch Codex with F6 dashboard and F7 mode switch
  codex-workflow run <file|name> [options]   Run a workflow file or registered name
  codex-workflow resume <runId> [options]    Re-run a recorded run, reusing its cached agents
  codex-workflow list [--json]               List workflows from .claude/workflows and ~/.claude/workflows
  codex-workflow serve [--port N] [--open]   Start the local web viewer for runs
  codex-workflow validate <file> [--json]    Parse & validate a workflow (no tokens used)
  codex-workflow runs [--json]               List recorded run history
  codex-workflow show <runId> [--json]       Show a recorded run
  codex-workflow doctor                      Check Bun, agent backends, the provider config, and the viewer

Run options:
  --tui                      Watch this run in the terminal instead of opening a viewer
  --mode direct|ultra        Override the project setting for one ask. Off uses one read-only agent.
                             On uses up to 6 read-only agents by default.
  --design                   Use Astra xhigh for design decisions in ask or implement
  --args <json|@file.json>   Arguments passed to the workflow as \`args\`
  --config <path>            Provider config file (TS/JS); auto-discovers codex-workflow.config.* in cwd / data dir
  --provider <name>          Run-level default provider from the config (per-agent: agent({provider}))
  --agent-settings <json>    Override model and effort for this run or agents set
  --size <size>              Advisory plan size: small, medium, large or unrestricted
  --detach                   Run in the background and notify when finished (run, ask, implement, resume)
  --strict                   Reject clocks, randomness, imports and host access in the script
  --snapshot                 Resume using the run's saved script
  --concurrency <n>          Max concurrent agents (explicit limit 256)
  --budget <tokens>          Output token budget shared across the run, such as 500k or 1.5m.
                             Ask and implement also accept +500k at the start or end of the task.
  --max-agents <n>           Hard cap on total agent() calls. Custom workflows default to 1000.
                             Ultra ask accepts 4–64 and implement accepts 3–64. Both default to 6.
  --agent-retries <n>        Retries per agent. Defaults to 2 for custom runs and 0 for built-ins.
                             Implement uses a fixed limit of 0 retries.
  --agent-timeout <ms>       Per-agent total-duration timeout in ms (0 disables; default 900000)
  --cwd <dir>                Working directory for agents (default: cwd)
  --bun <path>               Path to the Bun binary
  --idle-timeout <ms>         Bun child idle watchdog in ms (0 disables; default 300000)
  --json                     Emit machine-readable JSON (suppresses progress & viewer)
  --quiet                    Suppress progress output
  --no-progress              Plain (non-TTY) progress lines

Viewer:
  run starts an in-process viewer on a random port (lives for the run; stays up
  after it finishes in a terminal until Ctrl-C). serve is a standalone viewer for
  browsing all past runs.
  --port <n>                 Viewer port for \`serve\` (default 4173 or a free port)
  --open                     Open the run's viewer in the browser (run)
  --no-open                  Do not open a browser (serve)
  --no-web                   Do not start the viewer during \`run\`

  -h, --help                 Show this help
  -v, --version              Show version

Workflows are open TS/JS executed under Bun; each agent() spawns an independent backend session.
Every run needs a provider config (codex-workflow.config.ts) that names the backends/models; it is
auto-discovered in the project dir or the data dir, or passed with --config. Route a call with
agent({provider:"name"}) or agent({model:"id"}), or set a run default with --provider / config.default.
Pass run a path to a workflow file (e.g. examples/deep-research.js).
Bare names resolve from .claude/workflows and ~/.claude/workflows.
resume restores the workflow's script path / name and args from the run record
(reusing completed agents from its journal); --args and other flags override.
`;

// node:util's parseArgs treats `--flag -5` as ambiguous (a dash-prefixed token could be another
// flag) and throws before our own range validation ever runs. Rewrite `--flag -5` to `--flag=-5`
// for the string-typed numeric flags so a negative value reaches numericFlag()'s clear error
// instead of parseArgs's generic "argument is ambiguous" message.
const NUMERIC_FLAGS = new Set([
  "concurrency",
  "budget",
  "max-agents",
  "agent-retries",
  "agent-timeout",
  "port",
  "idle-timeout",
]);

function preprocessNegativeNumericArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return out.concat(argv.slice(i));
    const next = argv[i + 1];
    if (
      arg !== undefined &&
      arg.startsWith("--") &&
      !arg.includes("=") &&
      NUMERIC_FLAGS.has(arg.slice(2)) &&
      next !== undefined &&
      /^-\d/.test(next)
    ) {
      out.push(`${arg}=${next}`);
      i++;
      continue;
    }
    if (arg !== undefined) out.push(arg);
  }
  return out;
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: preprocessNegativeNumericArgs(process.argv.slice(2)),
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    process.stderr.write(
      `error: ${error instanceof Error ? error.message : String(error)}\n\nRun \`codex-workflow --help\` for usage.\n`,
    );
    return 2;
  }

  const { values, positionals } = parsed;
  const command = positionals[0];
  const target = positionals[1];

  if (values.version) {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (values.help || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return command === undefined && !values.help ? 1 : 0;
  }

  if (values.lane && (command !== "tui" || target !== undefined)) {
    console.error("Use tui --lane without a run ID.");
    return 2;
  }
  if (command === "self-test") {
    if (!values.live || positionals.length !== 1 || Object.keys(values).some(name => name !== "live" && name !== "json")) {
      console.error("Usage: codex-workflow self-test --live [--json] (uses Codex usage)");
      return 2;
    }
    const { selfTestCommand } = await import("./cli/self-test.js");
    return selfTestCommand(values.json === true);
  }
  if (values.live) {
    console.error("Use --live with self-test.");
    return 2;
  }

  const flags = values as RunFlags & { short?: boolean };
  if (values["agent-settings"] !== undefined) {
    if (!["ask", "run", "resume", "implement", "agents"].includes(command)) {
      console.error("--agent-settings requires ask, run, resume, implement or agents set.");
      return 2;
    }
    flags.agentSettings = parseAgentSettings(JSON.parse(values["agent-settings"]));
    delete values["agent-settings"];
  }
  if (command === "effort" || command === "config") {
    const { effortCommand } = await import("./cli/effort.js");
    return effortCommand(flags.cwd ?? process.cwd(), command);
  }
  if (command === "agents") {
    const cwd = flags.cwd ?? process.cwd();
    const action = target ?? "show";
    if (action === "compact") {
      const value = positionals[2];
      if (flags.agentSettings || positionals.length > 3 || (value !== undefined && value !== "default" && !/^[1-9]\d*$/.test(value))) {
        console.error("Usage: codex-workflow agents compact [positive token count|default]");
        return 2;
      }
      if (value !== undefined) await setAutoCompactTokens(cwd, value === "default" ? undefined : Number(value));
      console.log((await readAgentSettings(cwd, true)).autoCompactTokens ?? DEFAULT_AUTO_COMPACT_TOKENS);
      return 0;
    }
    if (positionals.length > 2 || !["show", "set", "reset"].includes(action) ||
        (action === "set") !== !!flags.agentSettings) {
      console.error("Usage: codex-workflow agents show | set --agent-settings JSON | reset");
      return 2;
    }
    if (action !== "show") await writeAgentSettings(cwd, flags.agentSettings ?? {});
    console.log(JSON.stringify(await readAgentSettings(cwd), null, 2));
    return 0;
  }
  if (values.fullscreen && command !== "tui" && command !== "watch") {
    console.error("Use --fullscreen with tui or watch.");
    return 2;
  }
  if (values.size !== undefined && (command !== "ask" || !PLAN_SIZES.some(size => size === values.size))) {
    console.error("Use ask --size small|medium|large|unrestricted.");
    return 2;
  }
  if (values.check !== undefined && command !== "implement" && command !== "tasks") {
    console.error("--check is available with implement and tasks.");
    return 2;
  }
  if (values.snapshot && command !== "resume") {
    console.error("--snapshot is available with resume.");
    return 2;
  }
  if (values.detach) {
    if (!["run", "ask", "implement", "resume"].includes(command) || values.tui) {
      console.error("--detach requires run, ask, implement or resume without --tui.");
      return 2;
    }
    const { detachCommand } = await import("./cli/detach.js");
    return detachCommand(command, process.argv.slice(2), values.json === true);
  }
  if (command === "wait") {
    const { waitCommand } = await import("./cli/detach.js");
    return waitCommand(target, values);
  }
  if (command === "board" || command === "tasks") {
    const { boardCommand } = await import("./cli/board-command.js");
    return boardCommand(command, positionals.slice(1), values);
  }
  if (command === "mcp") {
    const { serveMcp } = await import("./mcp/server.js");
    await serveMcp({
      cwd: resolve(values.cwd ?? process.cwd()), version: readVersion().replace("codex-workflow ", ""),
      allowScripts: values["allow-scripts"] === true, allowWrite: values["allow-write"] === true, allowChecks: values["allow-checks"] === true,
    });
    return 0;
  }
  if (command === "compose") {
    const { composeCommand } = await import("./cli/compose.js");
    return composeCommand(positionals.slice(1).join(" "), values);
  }
  if (command === "bench") {
    const { benchCommand } = await import("./cli/bench.js");
    return benchCommand(values);
  }
  if (command === "implement" || command === "apply") {
    const allowed = command === "implement"
      ? ["cwd", "json", "quiet", "no-progress", "design", "check", "max-agents", "budget", "agentSettings"]
      : ["cwd", "json"];
    const unsupported = Object.keys(values).find(name => !allowed.includes(name));
    if (unsupported) {
      console.error(`--${unsupported} is unavailable with ${command}.`);
      return 2;
    }
    if (positionals.length > 2) {
      console.error(command === "implement" ? "Pass the task as one quoted argument." : "Provide a single run ID.");
      return 2;
    }
    if (command === "implement") {
      const { implementCommand } = await import("./cli/commands.js");
      return implementCommand(target, flags);
    }
    const { applyCommand } = await import("./cli/patch.js");
    return applyCommand(target, flags);
  }
  if (command === "save") {
    if (target && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(target)) {
      const { FileRunStore } = await import("./run-store.js");
      const { runsDir } = await import("./paths.js");
      if ((await new FileRunStore(runsDir()).get(target))?.implementation === true) {
        console.error("Use implement to start a new implementation run.");
        return 2;
      }
    }
    const {saveCommand} = await import("./cli/saved.js");
    return saveCommand(target, positionals[2], flags);
  }
  if (command === "stop-agent" || command === "restart-agent") {
    const index = Number(positionals[2]);
    if (positionals.length !== 3 || !target || !Number.isSafeInteger(index) || index < 1 || String(index) !== positionals[2]) {
      console.error("Provide a run ID and a positive agent index.");
      return 2;
    }
    const {controlAgent} = await import("./cli/control.js");
    const action = command === "stop-agent" ? "stop" : "restart";
    try {
      await controlAgent(workflowDataDir(), target, index, action);
      console.log(flags.json ? JSON.stringify({runId:target, index, action}) : "Requested " + action + " of agent " + index);
      return 0;
    } catch (error) {
      console.error("Agent control failed: " + (error instanceof Error ? error.message : String(error)));
      return 1;
    }
  }
  if (
    (values.mode !== undefined || values.design) &&
    (command !== "ask" || (values.mode !== undefined && !["direct", "ultra"].includes(values.mode)))
  ) {
    console.error("Use ask with --mode direct|ultra or --design.");
    return 2;
  }
  if (command === "ultracode") return modeCommand(target, flags, positionals.length > 2 ? positionals.slice(2).join(" ") : undefined);
  if (command === "pause" || command === "continue" || command === "cancel") {
    if (!target) {
      console.error("Provide the run ID from codex-workflow runs.");
      return 2;
    }
    const { controlRun } = await import("./cli/control.js");
    try {
      const state = await controlRun(workflowDataDir(), target, command);
      console.log(flags.json ? JSON.stringify({ runId: target, state }) : state);
      return 0;
    } catch {
      console.error("No active workflow controller for this run.");
      return 1;
    }
  }
  const dashboard = command === "tui" || command === "watch";
  if (dashboard || values.tui || (command === "demo" && process.stdout.isTTY && !values.json)) {
    if (flags.json || (!dashboard && !["run", "resume", "ask", "demo"].includes(command))) {
      console.error("--tui requires run, resume, ask or demo without --json.");
      return 2;
    }
    const { terminal } = await import("./cli/terminal.js");
    const args = process.argv.slice(2);
    const index = args.indexOf("--tui");
    if (index !== -1 && (args.indexOf("--") === -1 || index < args.indexOf("--"))) args.splice(index, 1);
    const cwd = flags.cwd ?? process.cwd();
    const runId = values.lane ? (await workflowLane(projectRoot(cwd))).runId : dashboard ? target : undefined;
    return terminal(cwd, runId, dashboard ? undefined : args, !!values.fullscreen);
  }
  if (command === "ask" || command === "demo")
    return builtInCommand(command, positionals.slice(1).join(" "), flags);
  const {
    doctorCommand,
    listCommand,
    resumeCommand,
    runCommand,
    runsCommand,
    serveCommand,
    showCommand,
    validateCommand,
  } = await import("./cli/commands.js");

  switch (command) {
    case "run":
      return runCommand(target, flags);
    case "resume":
      return resumeCommand(target, flags);
    case "list":
      return listCommand(flags);
    case "serve":
      return serveCommand(flags);
    case "validate":
      return validateCommand(target, flags);
    case "runs":
      return runsCommand(flags);
    case "show":
      return showCommand(target, flags);
    case "doctor":
      return doctorCommand(flags);
    default:
      process.stderr.write(`error: unknown command "${command}"\n\nRun \`codex-workflow --help\` for usage.\n`);
      return 2;
  }
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return `codex-workflow ${pkg.version ?? "0.0.0"}`;
  } catch {
    return "codex-workflow (unknown version)";
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
