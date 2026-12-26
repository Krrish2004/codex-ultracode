import { execFile, spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { MouseInput } from "./mouse-input.js";
import { paneLayout } from "./workflow-panes.js";
import { point } from "./pointer.js";
import width from "string-width";
import { emitKeypressEvents, type Interface, type Key } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { workflowDataDir } from "../paths.js";
import { readAgentSettings, writeAgentSettings } from "../agent-settings.js";
import { changeModelEditor, modelEditor } from "./model-editor.js";
import { controlAgent, controlRun, type ControlState } from "./control.js";
import { ActivityReader } from "./activity.js";
import { SnapshotReader } from "./snapshot.js";
import { hasUltracodeKeyword, PLAN_SIZES, ProjectMode, projectRoot, workflowSession } from "./ultracode.js";
import {
  activate,
  backToParent,
  beginSave,
  clean,
  compactFrame,
  cycleMaxAgents,
  editQuestion,
  cycleFilter,
  frame,
  inAgentList,
  monitorRun,
  move,
  moveAgent,
  movePhase,
  newView,
  parallelQuestion,
  requestControl,
  rows,
  toggleFollow,
  updateHistory,
  updateSnapshot,
  type View,
} from "./terminal-view.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const exec = promisify(execFile);

export function askArgs(view: View) {
  const ultra = parallelQuestion(view);
  return [
    "ask",
    "--mode",
    ultra ? "ultra" : "direct",
    ...(ultra ? ["--max-agents", String(view.maxAgents), "--size", view.planSize] : []),
    ...(view.design ? ["--design"] : []),
    "--",
    view.input,
  ];
}

export async function editSave(
  view: View,
  str: string,
  key: Key,
  execute: (file: string, args: string[]) => Promise<{ stdout: string }> = exec,
) {
  const editor = view.save;
  if (!editor) return;
  view.message = "";
  if (key.name !== "return") {
    if (key.name === "escape") delete view.save;
    else if (key.name === "tab") editor.scope = editor.scope === "project" ? "user" : "project";
    else if (key.name === "backspace") editor.name = Array.from(editor.name).slice(0, -1).join("");
    else if (str && !key.ctrl && !key.meta && !str.includes("\x1b"))
      editor.name = (editor.name + clean(str)).slice(0, 255);
    return;
  }

  const name = editor.name.trim();
  if (!name) {
    view.message = "Enter a workflow name";
    return;
  }
  try {
    // Capture both pipes outside the TTY and keep user-provided names positional.
    const args = [cli, "save", "--cwd", editor.cwd, ...(editor.scope === "user" ? ["--user"] : []), "--", editor.runId, name];
    const { stdout } = await execute(process.execPath, args);
    delete view.save;
    view.message = clean(stdout).trim() || "Saved workflow " + name;
  } catch (error) {
    const stderr = (error as { stderr?: string })?.stderr;
    const message = stderr || (error instanceof Error ? error.message : "");
    view.message = clean(message).trim().replace(/^error: /, "") || "Could not save workflow";
  }
}

// A detached CLI owns the workflow. Closing the panel releases the IPC link without
// killing its agents. Keep startup diagnostics on an anonymous file descriptor.
function launch(args: string[], cwd: string): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), "workflow-launch-"));
  const file = path.join(dir, "stderr");
  const fd = openSync(file, "wx+", 0o600);
  unlinkSync(file);
  rmdirSync(dir);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--json", ...args], {
      cwd,
      detached: true,
      stdio: ["ignore", "ignore", fd, "ipc"],
    });
    child.once("error", reject);
    child.once("message", (message) => {
      const data = message as { type?: string; runId?: string };
      if (data.type !== "workflow-started" || !data.runId) return;
      child.removeAllListeners("exit");
      child.disconnect();
      child.unref();
      resolve(data.runId);
    });
    child.once("exit", (code) => {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const error = clean(buf.toString("utf8", 0, n))
        .trim()
        .split("\n")
        .find((s) => /error|failed/i.test(s));
      reject(new Error(error || "Workflow exited before starting (" + code + ")"));
    });
  }).finally(() => closeSync(fd));
}

function navigate(state: View, page: View["page"]) {
  state.following = false;
  state.page = page;
  state.scroll = 0;
  state.message = "";
  state.confirm = "";
  if (page === "history") {
    state.cursor = Math.max(
      0,
      state.history.findIndex((r) => r.runId === state.snapshot?.record.runId),
    );
    state.offset = 0;
  }
}

export async function terminal(cwd: string, target?: string, args?: string[], fullscreen = false): Promise<number> {
  const input = process.stdin,
    output = process.stdout;
  if (!input.isTTY || !output.isTTY) {
    console.error("The workflow panel needs an interactive terminal. Use runs or show for plain text.");
    return 2;
  }
  const dataDir = workflowDataDir();
  const session = workflowSession();
  const reader = new SnapshotReader(dataDir, session);
  const activity = new ActivityReader();
  const mode = new ProjectMode(dataDir, cwd);
  const view = newView();
  view.project = mode.root;
  async function readPreferences() {
    const prefs = await mode.settings();
    view.ultra = prefs.enabled;
    view.planSize = prefs.size;
    view.keyword = prefs.keyword;
    view.session = prefs.session;
  }
  async function toggleMode() {
    await mode.change("toggle");
    await readPreferences();
  }
  await readPreferences();
  const projects = new Map<string, string>();
  function inProject(dir: string | undefined) {
    if (!dir) return false;
    if (!projects.has(dir)) {
      try {
        projects.set(dir, projectRoot(dir));
      } catch {
        return false;
      }
    }
    return projects.get(dir) === mode.root;
  }
  // The standalone viewer can browse all projects. The dock stays scoped to its chat and project.
  async function history() {
    const all = await reader.list();
    return session || process.env.CODEX_ULTRA_SESSION === "1"
      ? all.filter((r) => inProject(r.cwd))
      : all;
  }
  updateHistory(view, await history());
  let current: string | undefined;
  let previous: View["page"] = "history";
  let done = false;
  let busy = false;
  let paste = false;
  let lastFrame = "";
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const exit = () => {
    done = true;
    finish();
  };
  const error = (e: unknown) => {
    view.message = e instanceof Error ? e.message : String(e);
  };
  let inlineLines = 0;
  let inlineWidth = 0;
  let origin = 1;
  let reporting = false;
  const docked = fullscreen && process.env.CODEX_ULTRA_SESSION === "1";
  const height = () => {
    const rows = output.rows || 24;
    return fullscreen ? rows : Math.min(rows, Math.max(5, Math.min(12, Math.floor(rows / 2))));
  };
  function clearInline() {
    if (!inlineLines) return "";
    const up = Math.min(inlineLines, output.rows || 24) - 1;
    inlineLines = 0;
    return "\r" + (up > 0 ? "\x1b[" + up + "A" : "") + "\x1b[J";
  }
  function draw() {
    if (done) return;
    const render = !fullscreen || (docked && height() < 17) ? compactFrame : frame;
    view.panes = (output.columns || 80) >= 62 && height() >= 7;
    const next = render(view, output.columns || 80, height(), !process.env.NO_COLOR);
    if (next === lastFrame) return;
    const lines = next.split("\r\n");
    if (fullscreen) {
      output.write("\x1b[H" + lines.map(line => line + "\x1b[K").join("\r\n") + "\x1b[J");
    } else {
      const request = inlineLines !== lines.length || inlineWidth !== output.columns || !lastFrame;
      if (request) reporting = true;
      output.write(clearInline() + next + (request ? "\x1b[6n" : ""));
      inlineLines = lines.length;
      inlineWidth = output.columns;
    }
    lastFrame = next;
  }
  async function refresh() {
    if (view.models) return;
    updateHistory(view, await history());
    if (view.save) return;
    if (view.page !== "compose") await readPreferences();
    if (!current || view.page === "history" || view.page === "compose") return;
    const snap = await reader.load(current);
    if (!snap) {
      current = undefined;
      delete view.snapshot;
      navigate(view, "history");
      view.message = "Run no longer available";
      return;
    }
    let control: ControlState | undefined;
    if (snap.record.status === "running") {
      try {
        control = await controlRun(dataDir, current, "status");
      } catch {
        /* Older or just-finished CLI runs may have no socket. */
      }
    }
    const agent = updateSnapshot(view, snap, control);
    view.activity =
      agent && (view.page === "agent" || view.page === "tree") ? await activity.read(snap.record, agent) : [];
  }
  async function select(id: string) {
    current = id;
    delete view.snapshot;
    view.cursor = view.offset = 0;
    view.agentList = false;
    view.filter = "all";
    view.collapsed.clear();
    navigate(view, "tree");
    await refresh();
  }
  async function start(argv: string[], dir: string) {
    view.message = "Starting workflow…";
    draw();
    const id = await launch(argv, dir);
    // A short run may finish between the launch handshake and the first poll.
    monitorRun(view, id);
    await select(id);
  }
  async function handle(str: string, key: Key) {
    const name = key.name ?? "";
    if (name === "paste-start") {
      paste = true;
      return;
    }
    if (name === "paste-end") {
      paste = false;
      return;
    }
    if (paste) {
      if (view.models) return;
      const text = clean(str || "").replaceAll("\n", " ");
      if (view.save) return editSave(view, text, {});
      if (view.page === "compose" && !view.confirm) editQuestion(view, "insert", text);
      return;
    }
    if ((key.ctrl && name === "c") || name === "f6") {
      exit();
      return;
    }
    if (view.confirm) {
      const action = view.confirm;
      if (str !== "y" && str !== "Y") {
        view.confirm = "";
        return;
      }
      if (action !== "launch") {
        // The invocation or the entire run may have changed while the prompt was open.
        await refresh();
        if (view.confirm !== action) return;
      }
      view.confirm = "";
      if (typeof action === "object") {
        await controlAgent(dataDir, action.runId, action.index, action.action);
        view.message = (action.action === "stop" ? "Stop" : "Restart") + " requested for agent " + action.index;
        return;
      }
      if (action === "cancel" && current) view.control = await controlRun(dataDir, current, "cancel");
      if (action === "resume" && current) await start(["resume", current], process.cwd());
      if (action === "launch") await start(askArgs(view), cwd);
      return;
    }
    if (view.save) return editSave(view, str, key);
    if (view.models) {
      view.message = "";
      if (name === "escape") delete view.models;
      else if (name === "return") {
        await writeAgentSettings(cwd, view.models.settings);
        view.agentSettings = view.models.settings;
        delete view.models;
        view.message = "Saved Codex settings for new runs in this project";
      } else view.models = changeModelEditor(view.models, name);
      return;
    }
    const browsing = view.page === "tree" || view.page === "agent";
    if ((browsing || view.page === "history" || view.page === "compose") &&
        (name === "f2" || (str === "m" && view.page !== "compose"))) {
      view.message = "";
      view.agentSettings = await readAgentSettings(cwd);
      view.models = modelEditor(view.agentSettings, view.maxAgents, browsing ? rows(view)[view.cursor] : undefined);
      return;
    }
    if (view.page === "compose") {
      view.message = "";
      if (key.meta && name === "w" && view.keyword && !view.ultra && hasUltracodeKeyword(view.input)) {
        view.ignoreKeyword = !view.ignoreKeyword;
      } else if (name === "escape") navigate(view, "history");
      else if (name === "tab") view.design = !view.design;
      else if (name === "f7") await toggleMode();
      else if (name === "f8" && parallelQuestion(view)) cycleMaxAgents(view);
      else if (name === "f9" && parallelQuestion(view)) {
        const next = PLAN_SIZES[(PLAN_SIZES.indexOf(view.planSize) + 1) % PLAN_SIZES.length]!;
        await mode.setSize(next);
        view.planSize = next;
      } else if (["backspace", "delete", "left", "right", "home", "end"].includes(name)) editQuestion(view, name);
      else if (key.ctrl && name === "a") editQuestion(view, "home");
      else if (key.ctrl && name === "e") editQuestion(view, "end");
      else if (name === "return" && view.input.trim()) view.confirm = "launch";
      else if (str && !key.ctrl && !key.meta && !str.includes("\x1b"))
        editQuestion(view, "insert", clean(str));
      return;
    }
    if (str === "z" && !docked) {
      output.write(fullscreen ? "\x1b[?1049l" : clearInline() + "\x1b[?1049h");
      fullscreen = !fullscreen;
      lastFrame = "";
      return;
    }
    if (str === "q") {
      exit();
      return;
    }
    view.message = "";
    if (str === "s") {
      beginSave(view, cwd);
      return;
    }
    if (str === "x" || str === "r") {
      requestControl(view, str);
      return;
    }
    if (str === "u" || name === "f7") {
      await toggleMode();
      view.message = view.ultra
        ? "Ultracode on · Up to " + view.maxAgents + " calls per question"
        : view.keyword ? "Ultracode off · Type ultracode to enable it for one question" : "Ultracode off · Direct answers";
      return;
    }
    if (str === "?" && view.page !== "help") {
      previous = view.page;
      navigate(view, "help");
      return;
    }
    if (name === "escape" || name === "left" || (str === "?" && view.page === "help")) {
      if (view.page === "help") navigate(view, previous);
      else if (view.page === "history") exit();
      else if (backToParent(view)) return;
      else if (view.page === "tree") navigate(view, "history");
      else navigate(view, "tree");
      return;
    }
    const step = view.panes && view.page === "agent" ? paneLayout(output.columns, height()).room : Math.max(1, height() - (fullscreen ? 8 : 4));
    if (view.panes && view.page === "agent" && (name === "up" || name === "down")) {
      const prior = view.cursor;
      moveAgent(view, name === "up" ? "[" : "]", true);
      if (view.cursor !== prior) view.expanded = false;
    } else if (view.panes && view.page === "agent" && name === "return") {
      view.expanded = !view.expanded;
      view.scroll = 0;
    } else if (name === "up" || str === "k") move(view, -1);
    else if (name === "down" || str === "j") move(view, 1);
    else if (str === "[" || str === "]") {
      if (view.page === "tree") movePhase(view, str);
      else moveAgent(view, str);
    } else if (name === "pageup") move(view, -step);
    else if (name === "pagedown") move(view, step);
    else if (name === "home") move(view, -Infinity);
    else if (name === "end") move(view, 1e8);
    else if (view.page === "history" && (str === "n" || (name === "return" && !view.history.length))) {
      view.input = "";
      delete view.caret;
      view.ignoreKeyword = false;
      view.design = false;
      navigate(view, "compose");
      view.agentSettings = await readAgentSettings(cwd);
    } else if (str === "d" && view.page === "history") await start(["demo"], cwd);
    else if (name === "return" || name === "right") {
      const record = view.history[view.cursor];
      if (view.page === "history" && record) await select(record.runId);
      else if (view.page === "tree") {
        view.expanded = false;
        activate(view);
      }
    } else if (str === "p" && browsing && current && view.control &&
               view.snapshot?.record.status === "running") {
      const op = view.control === "paused" ? "continue" : "pause";
      view.control = await controlRun(dataDir, current, op);
      view.message = op === "pause" ? "Paused new calls · Active agents can finish" : "Resumed";
    } else if (view.page === "tree" && view.snapshot && current) {
      if (str === "o") navigate(view, "result");
      if (str === "l") navigate(view, "logs");
      if (str === "a") toggleFollow(view);
      if (str === "f" && (!view.panes || inAgentList(view))) cycleFilter(view);
    }
  }

  // Serialize reads and keyboard actions so refreshes cannot replace a new selection.
  let actions = Promise.resolve();
  function enqueue(action: () => Promise<void>) {
    actions = actions
      .then(async () => {
        if (done) return;
        busy = true;
        try {
          await action();
        } catch (e) {
          error(e);
        } finally {
          busy = false;
        }
        if (!paste) draw();
      })
      .catch((e) => {
        error(e);
        exit();
      });
  }
  const press = (str: string, key: Key) => enqueue(() => handle(str, key));
  const resize = () => {
    // tmux reflows the old rows before delivering SIGWINCH.
    if (inlineLines && output.columns && output.columns < inlineWidth && process.env.TMUX) {
      inlineLines = lastFrame.split("\r\n").reduce((count, line) =>
        count + Math.max(1, Math.ceil(width(line) / output.columns)), 0);
    }
    lastFrame = "";
    draw();
  };
  const keyboard = new PassThrough();
  const decoder = new MouseInput({
    expectCursor: () => !fullscreen && reporting,
    keys: data => { keyboard.write(data); },
    cursor: row => {
      if (!fullscreen && reporting) {
        origin = Math.max(1, row - inlineLines + 1);
        reporting = false;
      }
    },
    mouse: event => enqueue(async () => {
      if (paste || !lastFrame) return;
      const compact = !fullscreen || (docked && height() < 17);
      const key = point(view, { ...event, y: event.y - (fullscreen ? 1 : origin) + 1 },
        lastFrame, output.columns || 80, height(), compact);
      if (key === "alt-w") await handle("", { name: "w", meta: true });
      else if (key) await handle(key.length === 1 ? key : "", { name: key });
    }),
  });
  const receive = (data: Buffer) => decoder.write(data);
  const raw = input.isRaw;
  let timer: ReturnType<typeof setInterval> | undefined;
  if (target && !view.history.some((r) => r.runId === target)) {
    console.error("Unknown workflow run.");
    return 1;
  }
  try {
    // A lone Escape should dismiss the editor before the next shortcut arrives.
    emitKeypressEvents(keyboard, { escapeCodeTimeout: 80 } as Interface & { escapeCodeTimeout: number });
    input.setRawMode(true);
    input.resume();
    keyboard.on("keypress", press);
    input.on("data", receive);
    output.on("resize", resize);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, exit);
    output.write((fullscreen ? "\x1b[?1049h" : "\r\n") + "\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h");
    const live = view.history.find((r) => r.status === "running" && inProject(r.cwd));
    if (args) await start(args, process.cwd());
    else if (target || live) await select(target ?? live!.runId);
    draw();
    timer = setInterval(() => {
      if (!busy) enqueue(refresh);
    }, 420);
    await closed;
  } finally {
    done = true;
    clearInterval(timer);
    input.off("data", receive);
    decoder.close();
    keyboard.off("keypress", press);
    keyboard.destroy();
    output.off("resize", resize);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(sig, exit);
    input.setRawMode(raw);
    input.pause();
    output.write((fullscreen ? "\x1b[?1049l" : clearInline()) + "\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?2004l\x1b[?25h");
  }
  return 0;
}
