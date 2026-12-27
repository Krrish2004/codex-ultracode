import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { emitKeypressEvents, type Interface, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import stringWidth from "string-width";
import { hasLaunchSession, readAgentSettings, writeAgentSettings, type Effort } from "../agent-settings.js";
import { WorkflowInputError } from "../errors.js";
import { workflowDataDir } from "../paths.js";
import { MouseInput, type PointerEvent } from "./mouse-input.js";
import { fit } from "./terminal-view.js";
import { PLAN_SIZES, ProjectMode } from "./ultracode.js";

type Page = "effort" | "config";
type Action = "save" | "session" | "cancel";
type Preferences = Awaited<ReturnType<ProjectMode["settings"]>>;
const sizes = {
  small: "small (aim for <5 agents)",
  medium: "medium (aim for <10 agents)",
  large: "large (aim for <50 agents)",
  unrestricted: "unrestricted",
};
const levels: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const toggle = (value: boolean) => value ? "on" : "off";

interface PickerRequest {
  model: string;
  current: string;
  levels: { id: string; label: string }[];
  reply: string;
}

interface Picker extends PickerRequest {
  identity: Pick<Stats, "dev" | "ino">;
}

function validReply(stat: Stats): boolean {
  return stat.isFile() && stat.size === 0 && stat.nlink === 1 && stat.uid === process.getuid?.();
}

async function parsePicker(raw: string): Promise<Picker> {
  const invalid = new WorkflowInputError("Invalid native effort picker.");
  if (raw.length > 8192) throw invalid;
  let data: PickerRequest;
  try {
    data = JSON.parse(raw);
  } catch {
    throw invalid;
  }
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  if (!data || Object.keys(data).length !== 4 || typeof data.model !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9 .:_/()-]{0,127}$/.test(data.model) ||
      !Array.isArray(data.levels) || !data.levels.length || data.levels.length > 16 ||
      data.levels.some(level => !level || Object.keys(level).length !== 2 ||
        typeof level.id !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(level.id) ||
        typeof level.label !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,31}$/.test(level.label)) ||
      new Set(data.levels.map(l => l.id)).size !== data.levels.length ||
      !data.levels.some(l => l.id === data.current) ||
      !runtime || !path.isAbsolute(runtime) || path.resolve(runtime) !== runtime ||
      typeof data.reply !== "string" || path.dirname(data.reply) !== runtime ||
      !/^picker-[a-zA-Z0-9._-]+$/.test(path.basename(data.reply))) throw invalid;
  const dir = await lstat(runtime);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) throw invalid;
  const identity = await lstat(data.reply);
  if (!validReply(identity)) throw invalid;
  return { ...data, identity };
}

async function sendChoice(picker: Picker, sessionOnly: boolean, index: number): Promise<void> {
  // Never create or truncate a replaced file. Rust reads the reply after the popup exits.
  const handle = await open(picker.reply, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!validReply(stat) || stat.dev !== picker.identity.dev || stat.ino !== picker.identity.ino) {
      throw new WorkflowInputError("Invalid native effort reply file.");
    }
    await handle.writeFile((sessionOnly ? "session:" : "default:") + index);
  } finally {
    await handle.close();
  }
}

export class EffortPanel {
  private row = 0;
  private message = "";
  private draft: Preferences;
  private readonly stops: Effort[];
  private selection: number;
  private effortSelected = false;
  private confirm: Action | undefined;
  private hits: { y: number; start: number; end: number; key: string }[] = [];

  private constructor(
    private readonly mode: ProjectMode,
    private readonly page: Page,
    private readonly original: Preferences,
    effort: Effort | undefined,
    private readonly picker: Picker | undefined,
  ) {
    this.draft = original;
    this.stops = effort && !levels.includes(effort)
      ? effort === "minimal" ? [effort, ...levels] : [...levels, effort]
      : levels;
    this.selection = picker ? picker.levels.findIndex(l => l.id === picker.current) : this.stops.indexOf(effort ?? "medium");
  }

  static async open(cwd: string, page: Page): Promise<EffortPanel> {
    const mode = new ProjectMode(workflowDataDir(), cwd);
    const raw = process.env.CODEX_ULTRA_PICKER;
    const picker = page === "effort" && raw !== undefined ? await parsePicker(raw) : undefined;
    const effort = page === "effort" && !picker ? (await readAgentSettings(cwd)).all?.effort : undefined;
    return new EffortPanel(mode, page, await mode.settings(), effort, picker);
  }

  async save(sessionOnly: boolean): Promise<void> {
    const { enabled, keyword, size } = this.draft;
    if (this.effortSelected && this.picker) {
      await sendChoice(this.picker, sessionOnly, this.selection);
    } else if (this.effortSelected) {
      const effort = this.stops[this.selection]!;
      // Re-read so edits to unrelated agent selectors made while the panel was open survive.
      const settings = await readAgentSettings(this.mode.root, !sessionOnly);
      await writeAgentSettings(this.mode.root, { ...settings, all: { ...settings.all, effort } }, sessionOnly);
    }
    if (enabled !== this.original.enabled) await this.mode.change(toggle(enabled), sessionOnly);
    if (keyword !== this.original.keyword) await this.mode.setKeyword(keyword);
    if (size !== this.original.size) await this.mode.setSize(size);
  }

  key(name: string): Action | undefined {
    this.message = "";
    const pending = this.confirm;
    this.confirm = undefined;
    if (name === "escape") return "cancel";
    if (name === "return" || name === "enter" || (name === "s" && this.page === "effort")) {
      const action = name === "s" ? "session" : "save";
      if (action === "session" && !hasLaunchSession(this.mode.root)) {
        this.message = "Open codex-ultra for session-only settings";
        return undefined;
      }
      const level = this.picker?.levels[this.selection];
      if (level && this.effortSelected && /^(max|ultra)$/i.test(level.id) && pending !== action) {
        this.confirm = action;
        this.message = "Confirm " + level.label + " with " + (name === "s" ? "s" : "Enter") + " · Higher token use";
        return undefined;
      }
      return action;
    }
    const step = name === "left" || name === "up" ? -1 : 1;
    if (this.page === "effort") {
      const count = this.picker?.levels.length ?? this.stops.length;
      if (name === "tab") {
        this.draft = { ...this.draft, enabled: !this.draft.enabled };
      } else if (name === "left" || name === "right") {
        this.effortSelected = true;
        this.selection = Math.max(0, Math.min(count - 1, this.selection + step));
      } else if (/^stop\d+$/.test(name) && Number(name.slice(4)) < count) {
        this.effortSelected = true;
        this.selection = Number(name.slice(4));
      }
    } else if (name === "up" || name === "down" || name === "tab") {
      this.row = (this.row + step + 3) % 3;
    } else if (name === "left" || name === "right" || name === "space") {
      const { enabled, keyword, size } = this.draft;
      const index = (PLAN_SIZES.indexOf(size) + step + PLAN_SIZES.length) % PLAN_SIZES.length;
      const updates = [{ enabled: !enabled }, { keyword: !keyword }, { size: PLAN_SIZES[index]! }];
      this.draft = { ...this.draft, ...updates[this.row] };
    }
    return undefined;
  }

  mouse({ x, y, kind }: PointerEvent): Action | undefined {
    if (kind === "back") return "cancel";
    if (kind !== "click") return this.key(this.page === "config" ? kind : kind === "up" ? "left" : "right");
    const hit = this.hits.find(h => h.y === y && x >= h.start && x <= h.end);
    if (!hit) return undefined;
    if (hit.key.startsWith("row")) {
      this.row = Number(hit.key.slice(3));
      return this.key("space");
    }
    return this.key(hit.key);
  }

  render(columns: number, rows: number, color: boolean): string[] {
    this.hits = [];
    const width = Math.max(1, columns - 1);
    const short = rows < 9 || (this.page === "effort" && width < 65 && rows < 10);
    const { enabled, keyword, size } = this.draft;
    const style = (code: string, text: string) => color ? "\x1b[" + code + "m" + text + "\x1b[0m" : text;
    const lines: string[] = [];
    const add = (text: string) => { lines.push(text); };
    const hit = (key: string, start: number, end: number) =>
      this.hits.push({ key, y: lines.length + 1, start: start + 1, end: end + 1 });
    if (!short) add("─".repeat(width));
    if (this.page === "config") {
      if (rows >= 5) add(style("1", "  Settings  ") + style("1;7", " Config "));
      if (!short) {
        add("");
        add(style("2", "  ⌕ workflow"));
        add("");
      }
      const fields = [
        ["Dynamic workflows", toggle(enabled)],
        ["Ultracode keyword trigger", toggle(keyword)],
        ["Dynamic workflow size", width >= 31 + sizes[size].length ? sizes[size] : size],
      ] as const;
      fields.forEach(([label, value], i) => {
        hit("row" + i, 0, width - 1);
        const space = Math.max(1, Math.min(26, width - 5 - value.length));
        const text = (i === this.row ? "  ❯ " : "    ") + fit(label, space).padEnd(space) + " " + value;
        add(style(i === this.row ? "1" : "22", fit(text, width)));
      });
    } else {
      const names = this.picker?.levels.map(level => level.label) ?? this.stops;
      const letters = names.join("").length;
      const minimum = letters + 2 * (names.length - 1);
      const wide = width >= Math.max(65, minimum + 21);
      const preferred = this.picker ? Math.max(43, minimum + 6) : 43;
      const track = Math.max(1, Math.min(preferred, width - (wide ? 21 : 2)));
      const pad = " ".repeat(Math.max(0, Math.floor((width - track - (wide ? 20 : 0)) / 2)));
      const compact = track < minimum;
      const starts = names.map((label, i) => names.length === 1 ? Math.floor((track - label.length) / 2) :
        names.slice(0, i).join("").length + Math.round(i * (track - letters) / (names.length - 1)));
      const position = (i: number) => this.picker && !compact ? starts[i]! + Math.floor(names[i]!.length / 2) :
        Math.round(i * (track - 1) / Math.max(1, names.length - 1));
      const pointer = position(this.selection);
      const ultra = style(enabled ? "1;35" : "1", "Ultracode  " + toggle(enabled));
      if (rows >= 6) add(style("1", fit(this.picker ? "  Effort · " + this.picker.model : "  Effort", width)));
      if (!short) add("");
      if (rows >= 7) add(pad + "Faster" + " ".repeat(Math.max(0, track - 13)) + "Smarter");
      const labels: string[] = [];
      let used = 0;
      names.forEach((label, i) => {
        const start = i === 0 ? 0 : Math.floor((position(i - 1) + position(i)) / 2) + 1;
        const end = i === names.length - 1 ? track - 1 : Math.floor((position(i) + position(i + 1)) / 2);
        hit("stop" + i, pad.length + start, pad.length + end);
        if (compact && i !== this.selection) return;
        const left = Math.max(used, Math.min(track - label.length, position(i) - Math.floor(label.length / 2)));
        this.hits.push({
          key: "stop" + i, y: lines.length + 2, start: pad.length + left + 1, end: pad.length + left + label.length,
        });
        labels.push(" ".repeat(left - used), style(i === this.selection ? "1;38;2;93;184;166" : "2", label));
        used = left + label.length;
      });
      const switchStart = pad.length + track + 5;
      if (wide) hit("tab", switchStart, switchStart + 13);
      add(pad + "─".repeat(pointer) + "▲" + "─".repeat(track - pointer - 1) + (wide ? "     " + ultra : ""));
      if (wide) hit("tab", switchStart, switchStart + 13);
      add(pad + labels.join("") + (wide ? " ".repeat(Math.max(0, track - used) + 5) + style("2", "tab to toggle") : ""));
      if (!wide) {
        hit("tab", 0, width - 1);
        add(pad + ultra + style("2", "   tab to toggle"));
      }
      if (rows > lines.length + 1) add(style("2", fit(pad + (this.message ||
        (enabled ? "Ultracode: dynamic workflows on every task" : "")), width)));
    }
    if (rows > lines.length + 1) add("");
    const hint = this.page === "config" ? "↑/↓ to navigate · ←/→ to change" : "←/→ to adjust · s to use this session only";
    const compactHint = this.page === "config" ? "↑↓ select · ←→ change" : "←→ adjust · s session";
    const footer = width >= 77 ? hint + " · enter to save · esc to cancel" :
      width >= 50 ? compactHint + " · enter save · esc cancel" :
      (this.page === "config" ? "↑↓ ←→" : "←→ s") + " · enter save · esc cancel";
    const help = fit((width >= 34 ? "  " : "") + footer, width);
    for (const [word, key] of [["enter", "return"], ["esc", "escape"], ["s ", "s"]] as const) {
      const index = help.indexOf(word);
      if (index >= 0) hit(key, index, index + word.length - 1);
    }
    add(style("2", help));
    return lines.slice(0, rows).map(line => stringWidth(line) > width ? fit(line, width) : line);
  }
}

export async function effortCommand(cwd: string, page: Page): Promise<number> {
  const { stdin: input, stdout: output } = process;
  if (!input.isTTY || !output.isTTY) {
    console.error("The " + page + " panel needs an interactive terminal.");
    return 2;
  }
  const panel = await EffortPanel.open(cwd, page);
  const keyboard = new PassThrough();
  const raw = input.isRaw;
  let count = 0, origin = 1, reporting = false, paste = false;
  let result: Action | undefined;
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const clear = () => count ? "\r" + (count > 1 ? "\x1b[" + (count - 1) + "A" : "") + "\x1b[J" : "";
  const draw = (resize = false) => {
    const lines = panel.render(output.columns || 80, output.rows || 24, !process.env.NO_COLOR);
    const query = resize || lines.length !== count;
    output.write(clear() + lines.join("\r\n") + (query ? "\x1b[6n" : ""));
    count = lines.length;
    if (query) reporting = true;
  };
  const resize = () => draw(true);
  const accept = (action: Action | undefined) => {
    if (!action) return draw();
    result = action;
    finish();
  };
  const cancel = () => accept("cancel");
  const decoder = new MouseInput({
    keys: data => { keyboard.write(data); },
    cursor: row => { origin = Math.max(1, row - count + 1); reporting = false; },
    expectCursor: () => reporting,
    mouse: event => { if (!result && !paste) accept(panel.mouse({ ...event, y: event.y - origin + 1 })); },
  });
  const receive = (data: Buffer) => decoder.write(data);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  try {
    emitKeypressEvents(keyboard, { escapeCodeTimeout: 80 } as Interface & { escapeCodeTimeout: number });
    keyboard.on("keypress", (_str: string, key: Key) => {
      if (result) return;
      if (key.name === "paste-start" || key.name === "paste-end") paste = key.name === "paste-start";
      else if (!paste) accept(key.ctrl && key.name === "c" ? "cancel" : panel.key(key.name ?? ""));
    });
    input.setRawMode(true);
    input.on("data", receive);
    input.once("end", cancel);
    input.resume();
    for (const signal of signals) process.on(signal, cancel);
    output.on("resize", resize);
    output.write("\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h");
    draw();
    await closed;
  } finally {
    input.off("data", receive);
    input.off("end", cancel);
    output.off("resize", resize);
    for (const signal of signals) process.off(signal, cancel);
    decoder.close();
    keyboard.destroy();
    input.setRawMode(raw);
    input.pause();
    output.write(clear() + "\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?2004l\x1b[?25h");
  }
  if (result && result !== "cancel") await panel.save(result === "session");
  return 0;
}
