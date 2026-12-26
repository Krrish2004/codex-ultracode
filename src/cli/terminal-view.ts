import { paneLayout, workflowPanes } from "./workflow-panes.js";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import width from "string-width";
import type { RunRecord } from "../run-store.js";
import type { AgentSettings } from "../agent-settings.js";
import { currentChoice, targetName, type ModelEditor } from "./model-editor.js";
import { formatUsage } from "../usage.js";
import type { AgentAction, ControlState } from "./control.js";
import type { AgentRow, Snapshot } from "./snapshot.js";
import { hasUltracodeKeyword, workflowRequest, type PlanSize } from "./ultracode.js";

type Page = "history" | "tree" | "agent" | "result" | "logs" | "help" | "compose";
type Filter = "all" | AgentRow["state"];
export const filters: Filter[] = ["all", "started", "failed", "completed", "cached", "skipped"];
const agentLimits = [6, 12, 24, 64] as const;
interface AgentConfirmation {
  action: AgentAction;
  runId: string;
  startedAt: number;
  index: number;
}
interface SaveEditor {
  runId: string;
  cwd: string;
  name: string;
  scope: "project" | "user";
}
interface RunNotice {
  runId: string;
  name: string;
  state: string;
  until?: number;
}

export interface View {
  page: Page;
  project: string;
  history: RunRecord[];
  monitored: Set<string>;
  notices: RunNotice[];
  snapshot?: Snapshot;
  control?: ControlState;
  activity: string[];
  ultra: boolean;
  keyword: boolean;
  session: boolean;
  planSize: PlanSize;
  following: boolean;
  maxAgents: (typeof agentLimits)[number];
  design?: boolean;
  filter: Filter;
  collapsed: Set<string>;
  cursor: number;
  scroll: number;
  offset: number;
  message: string;
  confirm: "" | "cancel" | "resume" | "launch" | AgentConfirmation;
  save?: SaveEditor;
  models?: ModelEditor;
  agentSettings?: AgentSettings;
  input: string;
  caret?: number;
  expanded?: boolean;
  agentList?: boolean;
  panes?: boolean;
  ignoreKeyword?: boolean;
}

export function newView(): View {
  return {
    page: "history",
    project: process.cwd(),
    history: [],
    monitored: new Set(),
    notices: [],
    activity: [],
    ultra: false,
    keyword: false,
    session: false,
    planSize: "medium",
    following: false,
    maxAgents: agentLimits[0],
    filter: "all",
    collapsed: new Set(),
    cursor: 0,
    scroll: 0,
    offset: 0,
    message: "",
    confirm: "",
    input: "",
  };
}

export function cycleMaxAgents(view: View) {
  view.maxAgents = agentLimits[(agentLimits.indexOf(view.maxAgents) + 1) % agentLimits.length]!;
}

export function parallelQuestion(view: View): boolean {
  return view.ultra || (!view.ignoreKeyword && hasUltracodeKeyword(view.input, view.keyword));
}

function saveTarget(view: View) {
  if (view.page === "history") return view.history[view.cursor];
  if (view.page === "tree" || view.page === "result" || view.page === "agent") return view.snapshot?.record;
}

export function beginSave(view: View, cwd: string) {
  const record = saveTarget(view);
  if (!record) return;
  if (record.status !== "completed") {
    view.message = "Only completed runs can be saved";
    return;
  }
  view.message = "";
  view.save = { runId: record.runId, cwd: path.resolve(cwd), name: "", scope: "project" };
}

export function clean(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, " ");
}

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function fit(value: string, size: number): string {
  if (size <= 0) return "";
  const text = clean(value).replaceAll("\n", " ");
  if (width(text) <= size) return text;
  let result = "",
    used = 1;
  for (const { segment } of segments.segment(text)) {
    used += width(segment);
    if (used > size) break;
    result += segment;
  }
  return result + "…";
}

export function textLines(value: string, size: number): string[] {
  return wrap(value, size, false);
}

// Prefer word boundaries in prose. Typed input and verbatim output must
// preserve every space, including the one directly under the cursor.
export function wrap(value: string, size: number, words = true): string[] {
  const lines: string[] = [];
  for (const line of clean(value).split("\n")) {
    if (width(line) <= size) {
      lines.push(line);
      continue;
    }
    let part = "",
      used = 0;
    for (const { segment } of segments.segment(line)) {
      const n = width(segment);
      if (n > size) continue;
      if (used + n > size) {
        const space = words ? part.lastIndexOf(" ") : -1;
        if (segment !== " " && space > 0 && part.slice(0, space).trim()) {
          lines.push(part.slice(0, space).trimEnd());
          part = part.slice(space + 1);
        } else {
          lines.push(part);
          part = "";
        }
        used = width(part);
        if (words && segment === " ") continue;
      }
      used += n;
      part += segment;
    }
    lines.push(part);
  }
  return lines;
}

export interface Row {
  label: string;
  agents: AgentRow[];
  agent?: AgentRow;
}
export function rows(view: View): Row[] {
  if (!view.snapshot) return [];
  const { phases, agents } = view.snapshot;
  const byPhase = new Map(phases.map((phase) => [phase, [] as AgentRow[]]));
  for (const a of agents) {
    if (view.filter === "all" || a.state === view.filter) byPhase.get(a.phase)?.push(a);
  }
  const result: Row[] = [];
  for (const [label, group] of byPhase) {
    if (!group.length && view.filter !== "all" && !view.panes && !view.agentList) continue;
    result.push({ label, agents: group });
    if (!view.collapsed.has(label)) {
      for (const agent of group) result.push({ label: agent.label, agents: group, agent });
    }
  }
  return result;
}

function canControlAgent(view: View, agent?: AgentRow): boolean {
  return (
    (view.page === "tree" || view.page === "agent") &&
    view.snapshot?.record.status === "running" &&
    (view.control === "running" || view.control === "paused") &&
    agent?.state === "started"
  );
}

function runAction(view: View, agent?: AgentRow) {
  const record = view.snapshot?.record;
  if (!record || (record.status === "running" && agent)) return;
  if (record.status !== "running" || !view.control) return "resume";
  if (view.control !== "cancelling") return "cancel";
}

export function requestControl(view: View, key: "x" | "r") {
  const record = view.snapshot?.record;
  if (!record || (view.page !== "tree" && view.page !== "agent")) return;
  view.following = false;
  const agent = rows(view)[view.cursor]?.agent;
  if (agent && canControlAgent(view, agent)) {
    view.confirm = {
      action: key === "x" ? "stop" : "restart",
      runId: record.runId,
      startedAt: record.startedAt,
      index: agent.index,
    };
  } else if (agent && record.status === "running") {
    view.message = "Agent " + agent.index + " unavailable · Select a phase for run controls";
  } else if (view.page === "tree" && !view.agentList && (!view.panes || !agent)) {
    const action = runAction(view, agent);
    if (key === "x" && action === "cancel") view.confirm = "cancel";
    if (key === "r" && action === "resume") {
      view.page = "result";
      view.scroll = 0;
      view.confirm = "resume";
    }
  }
}

export function monitorRun(view: View, runId: string) {
  if (view.monitored.has(runId)) return;
  view.monitored.add(runId);
  // Resuming reuses the run ID. Retire any notice from its previous attempt.
  if (view.notices.length) view.notices = view.notices.filter((notice) => notice.runId !== runId);
}

// History and the selected snapshot can observe the same transition on different polls.
function observeRun(view: View, record: RunRecord) {
  const { runId, name } = record;
  if (record.status === "running") monitorRun(view, runId);
  else if (view.monitored.delete(runId)) view.notices.push({ runId, name, state: runState(record) });
}

export function updateHistory(view: View, records: RunRecord[]) {
  if (view.history === records) return;
  const active = view.history[view.cursor]?.runId;
  view.history = records;
  for (const record of records) observeRun(view, record);
  if (view.page === "history" && active)
    view.cursor = Math.max(0, records.findIndex((record) => record.runId === active));
}

function followTarget(view: View): AgentRow | undefined {
  const snap = view.snapshot;
  if (!view.following || !snap || view.page !== "tree" || view.confirm) return;
  // Snapshot rows are in invocation order, even when phases overlap.
  for (let i = snap.agents.length - 1; i >= 0; i--) {
    const agent = snap.agents[i]!;
    if (agent.state !== "started") continue;
    view.collapsed.delete(agent.phase);
    return agent;
  }
}

export function toggleFollow(view: View): void {
  if (view.page !== "tree" || view.snapshot?.record.status !== "running") return;
  view.following = !view.following;
  if (!view.following) return;
  if (view.filter !== "all") {
    view.filter = "all";
    view.cursor = view.offset = 0;
  }
  view.activity = [];
  const target = followTarget(view);
  if (target) view.cursor = rows(view).findIndex((row) => row.agent?.index === target.index);
}

export function updateSnapshot(view: View, snap: Snapshot, control?: ControlState) {
  const focus = rows(view)[view.cursor];
  const previous = view.snapshot?.record;
  view.snapshot = snap;
  observeRun(view, snap.record);
  if (control) view.control = control;
  else delete view.control;
  if (snap.record.status !== "running" || previous?.runId !== snap.record.runId || previous.startedAt !== snap.record.startedAt)
    view.following = false;

  // The index identifies the invocation. Parallel calls can share a journal key.
  const target = followTarget(view) ?? focus?.agent;
  const list = rows(view);
  if (target || focus) {
    const same = list.findIndex((row) =>
      target ? row.agent?.index === target.index : !row.agent && row.label === focus?.label,
    );
    const phase = same < 0 && view.panes && target
      ? list.findIndex(row => !row.agent && row.label === target.phase)
      : -1;
    if (same >= 0) view.cursor = same;
    else if (phase >= 0) view.cursor = phase + Number(!!list[phase]?.agents.length);
    else view.cursor = Math.min(view.cursor, Math.max(0, list.length - 1));
    if (same < 0 && view.page === "agent") {
      view.page = "tree";
      view.agentList = !!view.panes;
      view.scroll = 0;
    } else if (view.panes && view.page === "tree" && view.agentList && !list[same]?.agent && list[same]?.agents.length) {
      view.cursor = same + 1;
    }
  }
  const agent = list[view.cursor]?.agent;
  const pending = view.confirm;
  if (
    typeof pending === "object" &&
    (pending.runId !== snap.record.runId ||
      pending.startedAt !== snap.record.startedAt ||
      !canControlAgent(view, agent) ||
      pending.index !== agent?.index)
  ) {
    view.confirm = "";
    view.message = "Agent " + pending.index + " no longer available";
  } else if (
    (pending === "cancel" || pending === "resume") &&
    (previous?.runId !== snap.record.runId ||
      previous.startedAt !== snap.record.startedAt ||
      previous.status !== snap.record.status ||
      pending !== runAction(view, agent))
  ) {
    view.confirm = "";
  }
  return agent;
}

export function move(view: View, delta: number) {
  if (view.page === "tree" && (view.panes || view.agentList)) {
    const list = rows(view);
    const current = list[view.cursor];
    const choices = inAgentList(view, current)
      ? list.filter(row => row.agent && row.agents === current?.agents)
      : list.filter(row => !row.agent);
    const index = choices.findIndex(row => row === current);
    const selected = choices[Math.max(0, Math.min(index + delta, choices.length - 1))];
    if (selected) view.cursor = list.indexOf(selected);
    view.following = false;
    view.scroll = 0;
    view.activity = [];
    return;
  }
  if (view.page === "tree" || view.page === "history") {
    view.following = false;
    view.activity = [];
    const count = view.page === "tree" ? rows(view).length : view.history.length;
    view.cursor = Math.max(0, Math.min(view.cursor + delta, count - 1));
    view.scroll = 0;
  } else {
    view.scroll = Math.max(0, view.scroll + delta);
  }
}

function moveToRow(view: View, key: "[" | "]", agent: boolean, samePhase = false): void {
  view.following = false;
  const list = rows(view);
  const group = list[view.cursor]?.agents;
  const step = key === "[" ? -1 : 1;
  for (let i = view.cursor + step; i >= 0 && i < list.length; i += step) {
    const row = list[i]!;
    if (samePhase && row.agents !== group) return;
    if (Boolean(row.agent) !== agent) continue;
    view.cursor = i;
    view.scroll = 0;
    view.activity = [];
    return;
  }
}

export function moveAgent(view: View, key: "[" | "]", samePhase = false): void {
  if (view.page === "agent") moveToRow(view, key, true, samePhase);
}

export function movePhase(view: View, key: "[" | "]"): void {
  if (view.page === "tree") {
    if (view.panes || view.agentList) {
      backToParent(view);
      move(view, key === "[" ? -1 : 1);
    } else moveToRow(view, key, false);
  }
}

export function inAgentList(view: View, row = rows(view)[view.cursor]): boolean {
  return view.page === "tree" && (!!view.agentList || !!row?.agent);
}

export function backToParent(view: View): boolean {
  if (!view.panes && !view.agentList) return false;
  if (view.page === "agent") {
    view.page = "tree";
    view.agentList = true;
  } else if (inAgentList(view)) {
    const selected = rows(view)[view.cursor];
    const label = selected?.agent?.phase ?? selected?.label;
    view.filter = "all";
    const phase = rows(view).findIndex(row => !row.agent && row.label === label);
    if (phase >= 0) view.cursor = phase;
    view.agentList = false;
  } else return false;
  view.following = false;
  view.activity = [];
  view.scroll = 0;
  return true;
}

export function cycleFilter(view: View) {
  const phase = rows(view)[view.cursor];
  view.following = false;
  view.activity = [];
  view.filter = filters[(filters.indexOf(view.filter) + 1) % filters.length]!;
  view.offset = 0;
  view.collapsed.clear();
  if (!view.panes && !view.agentList) {
    view.cursor = 0;
    return;
  }
  view.agentList = true;
  const label = phase?.agent?.phase ?? phase?.label;
  const list = rows(view);
  const start = list.findIndex(row => !row.agent && row.label === label);
  view.cursor = start < 0 ? 0 : start + Number(!!list[start]?.agents.length);
}

export function activate(view: View) {
  view.following = false;
  const row = rows(view)[view.cursor];
  if (!row) return;
  if (row.agent) {
    view.page = "agent";
    view.scroll = 0;
    view.activity = [];
  } else if (view.panes || view.agentList) {
    if (!row.agents.length && view.filter === "all") return;
    view.collapsed.delete(row.label);
    view.agentList = true;
    if (row.agents.length) view.cursor++;
    view.scroll = 0;
    view.activity = [];
  } else if (view.collapsed.has(row.label)) view.collapsed.delete(row.label);
  else view.collapsed.add(row.label);
}

const tint = {
  normal: "250;249;245",
  accent: "204;120;92",
  muted: "160;157;150",
  rule: "108;106;100",
  success: "93;184;166",
  warn: "232;165;90",
  error: "198;69;69",
};
type Tone = keyof typeof tint;
type Part = string | { text: string; tone: Tone; bold: boolean };
interface Line {
  left: Part[];
  right: Part[];
  selected: boolean;
}

function ink(text: string, tone: Tone = "normal", bold = false): Part {
  return { text, tone, bold };
}
function line(left: Part | Part[] = "", right: Part | Part[] = [], selected = false): Line {
  return { left: Array.isArray(left) ? left : [left], right: Array.isArray(right) ? right : [right], selected };
}

// Measure plain, sanitized terminal cells before applying any styles. Reserve the
// right column first so long task names can never push state or progress offscreen.
function paint(row: Line, size: number, color: boolean, native = false): string {
  function render(parts: Part[], limit: number) {
    let text = "",
      used = 0;
    for (const part of parts) {
      if (used >= limit) break;
      const raw = typeof part === "string";
      const value = fit(raw ? part : part.text, limit - used);
      if (color) {
        const tone = raw ? "normal" : part.tone;
        if (native && tone === "normal") text += "\x1b[" + (!raw && part.bold ? 1 : 22) + ";39m";
        else text += "\x1b[" + (!raw && part.bold ? 1 : 22) + ";38;2;" + tint[tone] + "m";
      }
      text += value;
      used += width(value);
    }
    return { text, used };
  }
  const right = render(row.right, size);
  const left = render(row.left, size - right.used - (right.used ? 1 : 0));
  const text = left.text + " ".repeat(Math.max(0, size - left.used - right.used)) + right.text;
  if (!color) return text;
  if (native) return text + "\x1b[0m";
  return "\x1b[48;2;" + (row.selected ? "37;35;32" : "24;23;21") + "m" + text + "\x1b[0m";
}

export const stateLabel = (state: string) => (state === "started" ? "running" : state);
function tone(state: string): Tone {
  if (state === "failed") return "error";
  if (["partial", "cancelled", "cancelling", "skipped", "paused"].includes(state)) return "warn";
  if (["completed", "cached"].includes(state)) return "success";
  return "accent";
}
export function icon(state: string): string {
  switch (state) {
    case "running":
    case "started":
      return "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(Date.now() / 130) % 10]!;
    case "failed":
      return "×";
    case "completed":
      return "✓";
    case "cached":
      return "↺";
    case "partial":
      return "!";
    case "paused":
      return "Ⅱ";
    default:
      return "·";
  }
}
function runState(record: RunRecord) {
  if (record.lastResume) return "resume " + record.lastResume.status;
  return record.failureCount && record.status === "completed" ? "partial" : record.status;
}
function elapsed(record: RunRecord) {
  const secs = Math.max(0, Math.floor(((record.completedAt ?? Date.now()) - record.startedAt) / 1000));
  return secs >= 60 ? Math.floor(secs / 60) + "m " + String(secs % 60).padStart(2, "0") + "s" : secs + "s";
}
export function valueText(value: unknown) {
  const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  return text.length > 64000 ? text.slice(0, 64000) + "\n… See the full output in codex-workflow show." : text;
}
function taskName(record: RunRecord) {
  const args = record.args as { task?: unknown } | undefined;
  if (typeof args?.task === "string" && args.task) return args.task;
  return record.name === "demo" || record.name === "demo.js" ? "Offline demo · Book exchange" : record.name;
}

function visible<T>(view: View, content: T[], height: number, cursor: boolean): T[] {
  const key = cursor ? "offset" : "scroll";
  if (cursor) view.offset = Math.max(view.cursor - height + 1, Math.min(view.offset, view.cursor));
  view[key] = Math.min(view[key], Math.max(0, content.length - height));
  return content.slice(view[key], view[key] + height);
}

function usage(view: View) {
  return (view.page === "compose" ? parallelQuestion(view) : view.ultra)
    ? "Up to " + view.maxAgents + " read-only calls" : "One read-only call";
}

function firstRun(view: View, size: number, height: number): Line[] {
  const roomy = size >= 46 && height >= 8;
  const action = (key: string, label: string) =>
    line([ink("  " + key + "   ", "accent", true), ink(label, "normal", true)]);
  const out = [line(ink("  No workflows yet", "muted"))];
  if (height < 3) return out;
  if (roomy) out.push(line());
  out.push(action("d", size >= 28 ? "Watch the offline demo" : "Offline demo"));
  if (roomy) out.push(line(ink("      Five simulated agents. No login needed.", "muted")), line());
  out.push(action("n", size >= 28 ? "Ask about this project" : "Ask a question"));
  if (roomy) out.push(line(ink("      " + usage(view) + " with Codex.", "muted")));
  if (height >= 10 && size >= 52) {
    out.push(line(), line([ink("  F7 / u", "accent", true), "   Toggle Ultracode for this project"]));
  }
  return out;
}

const dateFormat = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
function history(view: View, size: number, height: number): Line[] {
  if (!view.history.length) return firstRun(view, size, height);
  const header = size >= 52 && height >= 4;
  const columns = (date: string, count: string, status: Part, time: string): Part[] => [
    ...(size >= 78 ? [ink(date.padEnd(15) + "  ", "muted")] : []),
    ...(size >= 52 ? [ink(count.padStart(6) + "   ", "muted")] : []),
    status,
    ...(size >= 36 ? [ink(time.padStart(9), "muted")] : []),
  ];
  const out = header
    ? [line(ink("     Workflow", "muted"), columns("Started", "Agents", ink("Status".padEnd(9), "muted"), "Time"))]
    : [];
  const records = visible(view, view.history, height - out.length, true);
  records.forEach((record, i) => {
    const selected = i + view.offset === view.cursor;
    const state = runState(record);
    const left = [
      ink(selected ? "› " : "  ", "accent", true),
      ink(icon(state) + "  ", tone(state)),
      ink(taskName(record), "normal", selected),
    ];
    const status = ink(size >= 36 ? state.padEnd(9) : state, tone(state));
    const date =
      size >= 78 && Number.isFinite(new Date(record.startedAt).getTime())
        ? dateFormat.format(record.startedAt)
        : "";
    out.push(line(left, columns(date, String(record.agentCount ?? "·"), status, elapsed(record)), selected));
  });
  return out;
}

export function progress(agents: AgentRow[]) {
  const counts = { completed: 0, cached: 0, started: 0, failed: 0, skipped: 0 };
  for (const agent of agents) counts[agent.state]++;
  const total = agents.length;
  const done = total - counts.started;
  const state = counts.failed ? "failed" : counts.started ? "started" : counts.skipped ? "skipped" : "completed";
  const summary = Object.entries(counts)
    .filter(([, n]) => n)
    .map(([s, n]) => n + " " + stateLabel(s))
    .join("  ·  ");
  return { total, done, state, summary };
}

function details(view: View, size: number, row?: Row, compact = false): Line[] {
  const snap = view.snapshot;
  if (!snap) return [];
  const { record, agents, logs } = snap;
  const preview = view.page === "tree";
  const out: Line[] = [];
  function add(key: string, value: unknown, color: Tone = "accent") {
    if (value === undefined || value === "") return;
    const text = valueText(value);
    const parts = preview ? wrap(text.slice(0, 4 * size), size) : textLines(text, size);
    if (preview && (parts.length > 3 || text.length > 4 * size)) {
      parts.splice(3);
      parts[parts.length - 1] = fit(parts.at(-1) + "…", size);
    }
    if (out.length) out.push(line());
    out.push(line(ink(key, color, true)), ...parts.map((s) => line(s)));
  }

  if (record.lastResume) {
    add(
      "Resume " + record.lastResume.status,
      record.lastResume.error || "The previous result was retained.",
      "warn",
    );
  }
  if (view.page === "logs") {
    add("Event log", logs.join("\n") || "No messages yet.");
  } else if (view.page === "result") {
    const report = record.result as { summary?: unknown; checks?: unknown } | null;
    if (compact && record.fakeAgent && !record.lastResume && typeof report?.summary === "string" &&
        Array.isArray(report.checks) && report.checks.every(check => typeof check === "string")) {
      const stats = [runState(record), elapsed(record), agents.length + " agents"];
      out.push(line(ink("● Workflow · " + record.name, "normal", true)));
      out.push(line(ink("  └ " + stats.join(" · "), "muted")));
      add("Summary", report.summary);
      add("Checks", report.checks.map(check => "• " + check).join("\n"));
      return out;
    }
    add(
      record.lastResume ? "Previous result" : "Result",
      record.result ??
        record.error ??
        (record.status === "running" ? "Waiting for the final result…" : "No result."),
    );
    if (record.usage && (record.usage.input || record.usage.output))
      add(record.status === "running" ? "Prior tokens" : "Run tokens", formatUsage(record.usage));
    if (compact) {
      if (record.status === "running") {
        add("Progress", progress(agents).summary);
        add("Latest log", logs.at(-1));
      }
      return out;
    }
    add("Input", record.args);
    add("Run", record.runId);
    add("Working directory", record.cwd);
    add("Script", record.scriptPath);
    add("Provider config", record.runner?.configPath);
  } else if (row?.agent) {
    const a = row.agent;
    out.push(
      line(ink("Agent " + a.index, "accent", true), ink(icon(a.state) + " " + stateLabel(a.state), tone(a.state))),
    );
    out.push(...wrap(a.label, size).map((s) => line(ink(s, "normal", true))));
    const info = [a.phase, a.backend, a.model, a.effort].filter(Boolean).join("  ·  ");
    out.push(...wrap(info, size).map((s) => line(ink(s, "muted"))));
    if (a.usage) out.push(...wrap(formatUsage(a.usage), size).map((s) => line(ink(s, "muted"))));
    add("Error", a.error, "warn");
    add("Recent activity", (preview ? view.activity.slice(-3) : view.activity).join("\n"));
    add("Response", a.result);
    add("Prompt", a.prompt);
    add("Session", a.sessionId);
  } else {
    if (row) {
      const phase = snap.phases.indexOf(row.label) + 1;
      add("Phase " + phase + " of " + snap.phases.length, row.label);
      const summary = progress(row.agents).summary;
      out.push(...wrap(summary || "No agents", size).map((s) => line(ink(s, "muted"))));
    }
    add("Error", record.error, "warn");
    add("Progress", progress(agents).summary);
    add("Latest log", logs.at(-1));
    if (record.status !== "running")
      add(record.lastResume ? "Previous result" : "Result  ·  o to expand", record.result);
    add("Task", taskName(record));
  }
  return out;
}

function tree(view: View, all: Row[], size: number, height: number): Line[] {
  const snap = view.snapshot!;
  const result: Line[] = [];
  if (height > 1) {
    const { done, total } = progress(snap.agents);
    const filter = view.following ? "Following" : "Filter " + stateLabel(view.filter);
    const phases = snap.phases.length + (snap.phases.length === 1 ? " phase" : " phases");
    const ratio = done + "/" + total;
    const count = ratio + (total === 1 ? " agent" : " agents");
    const summary =
      [phases + "  ·  " + count, count, ratio].find((s) => s.length + filter.length + 2 <= size) ?? ratio;
    const filterTone = view.following ? "success" : view.filter === "all" ? "muted" : "warn";
    result.push(line(ink(summary, "muted"), ink(filter, filterTone)));
  }
  if (!all.length) {
    const message =
      view.filter === "all"
        ? "Waiting for the first phase…"
        : "No " + stateLabel(view.filter) + " agents. Press f to change filter.";
    return [...result, ...wrap(message, size).map((s) => line(ink(s, "muted")))];
  }

  const items = visible(view, all, height - result.length, true);
  items.forEach((row, i) => {
    const index = i + view.offset;
    const selected = index === view.cursor;
    const cursor = ink(selected ? "› " : "  ", "accent", true);
    if (row.agent) {
      const state = row.agent.state;
      const branch = all[index + 1]?.agent ? "├─ " : "└─ ";
      result.push(
        line(
          [cursor, ink(branch, "rule"), ink(icon(state) + " ", tone(state)), ink(row.label, "normal", selected)],
          ink(stateLabel(state), tone(state)),
          selected,
        ),
      );
      return;
    }
    const { done, total, state } = progress(row.agents);
    const meter: Part[] = [];
    if (total) {
      if (size >= 35) {
        const bars = Math.floor((done / total) * 6);
        meter.push(ink("━".repeat(bars), tone(state)), ink("─".repeat(6 - bars) + "  ", "rule"));
      }
      meter.push(ink(icon(state) + " " + done + "/" + total, tone(state)));
    } else meter.push(ink("0 agents", "muted"));
    result.push(
      line(
        [cursor, ink(view.collapsed.has(row.label) ? "▸ " : "▾ ", "accent"), ink(row.label, "normal", true)],
        meter,
        selected,
      ),
    );
  });
  return result;
}

function overview(view: View, all: Row[], size: number, height: number, color: boolean): string[] {
  const row = all[view.cursor];
  const split = size >= 88;
  const left = split ? Math.floor(size / 2) : size;
  const list = tree(view, all, left, height);
  if (!split) {
    if (row && height >= list.length + 4) list.push(line(), ...details(view, size, row));
    return list.slice(0, height).map((item) => paint(item, size, color));
  }
  const right = size - left - 3;
  const info = details(view, right, row);
  const divider = paint(line(ink(" │ ", "rule")), 3, color);
  return Array.from(
    { length: height },
    (_, i) => paint(list[i] ?? line(), left, color) + divider + paint(info[i] ?? line(), right, color),
  );
}

function help(size: number): Line[] {
  const out: Line[] = [];
  const entry = (keys: string, label: string) => {
    const indent = size >= 50 ? 15 : width(keys) + 2;
    const parts = wrap(label, size - indent);
    out.push(line([ink(keys.padEnd(indent), "success", true), parts[0]!]));
    for (const part of parts.slice(1)) out.push(line(" ".repeat(indent) + part));
  };
  out.push(line(ink("Navigation", "accent", true)));
  entry("↑ ↓  or j k", "Select or scroll");
  entry("↑ ↓", "In agent details, switch agents. Use j/k to scroll.");
  entry("Enter", "Expand or collapse the agent prompt and activity");
  entry("Alt+W", "Ignore or restore the keyword for this question");
  entry("Enter / →", "Open a run, its phase’s agent list, or agent details");
  entry("[ / ]", "In the tree, jump to the previous / next phase");
  entry("a", "Follow the newest running agent. Move to stop following.");
  entry("[ / ]", "In details, show the previous / next agent visible in the tree");
  entry("Esc / ←", "Back");
  entry("PgUp / PgDn", "Scroll one page");
  entry("Home / End", "First or last");
  entry("o / l", "Show output and inputs / logs");
  entry("f", "In the agent list, cycle the status filter");
  out.push(line(), line(ink("Controls", "accent", true)));
  entry("p", "Pause new agent calls or continue");
  entry("x / r", "On a running agent in the tree or details, stop / restart that agent after confirmation");
  entry("x", "On a phase, confirm cancellation of the entire run");
  entry("r", "Resume a finished run or select a phase to resume an interrupted run");
  entry("s", "Save a completed run");
  entry("Tab", "In the save dialog, switch between project and user scope");
  entry("m / F2", "Set Codex models and effort for new runs in this project. Use F2 while typing.");
  entry("F7 / u", "Toggle Ultracode for this project");
  entry("n", "Ask a read-only project question");
  entry("Tab", "In the question editor, switch between regular work and design decisions");
  entry("F8", "In Ultracode, cycle the call limit for a question (" + agentLimits.join(" / ") + ")");
  entry("F9", "Cycle the project plan size. The call limit still applies.");
  entry("d", "Start the offline demo");
  entry("z", "Expand or shrink the standalone panel");
  entry("F6 / q", "Close the panel. Active runs continue.");
  return out;
}

export function editQuestion(view: View, key: string, text = "") {
  const input = view.input;
  const cursor = view.caret ?? input.length;
  if (key === "backspace" && !view.ultra && !view.ignoreKeyword && workflowRequest(input, cursor, view.keyword)) {
    view.ignoreKeyword = true;
    return;
  }
  const units = segments.segment(input);
  const before = units.containing(cursor - 1)?.index ?? 0;
  const next = units.containing(cursor);
  const after = next ? next.index + next.segment.length : input.length;
  if (key === "left") view.caret = before;
  else if (key === "right") view.caret = after;
  else if (key === "home") view.caret = 0;
  else if (key === "end") view.caret = input.length;
  else {
    const start = key === "backspace" ? before : cursor;
    const end = key === "delete" ? after : cursor;
    if (input.length + text.length - (end - start) > 4000) return;
    view.input = input.slice(0, start) + text + input.slice(end);
    if (view.ignoreKeyword && !hasUltracodeKeyword(view.input)) view.ignoreKeyword = false;
    const position = start + text.length;
    const merged = segments.segment(view.input).containing(position - 1);
    view.caret = merged ? merged.index + merged.segment.length : position;
  }
}

function modelSummary(view: View): string {
  const defaults = view.agentSettings?.all;
  const count = Object.keys(view.agentSettings?.agents ?? {}).length;
  if (defaults || count) {
    const base = [defaults?.model, defaults?.effort].filter(Boolean).join(" ") || "Workflow defaults";
    return base + (count ? " · " + count + (count === 1 ? " override" : " overrides") : "") + " · F2 Models";
  }
  if (view.design) return "Design & decisions  ·  Astra 6.3 xhigh";
  return parallelQuestion(view) ? "Sol 6.2 high  ·  Astra 6.3 xhigh for decisions" : "Regular work  ·  Sol 6.2 high";
}

function compose(view: View, size: number, height: number): Line[] {
  const out: Line[] = [];
  const ultra = parallelQuestion(view);
  if (height >= 5 && size >= 52) {
    out.push(
      line(
        ink(
          ultra ? "Ultracode  ·  Plan, investigate, verify and synthesize" : "Direct  ·  One Codex agent",
          "success",
          true,
        ),
      ),
    );
  }
  const note = wrap(usage(view) + " using your Codex login.", size);
  if (height >= 5) out.push(line(ink(modelSummary(view), "accent")));
  if (height > note.length + out.length) out.push(...note.map((s) => line(ink(s, "muted"))));
  if (height > out.length + 2) out.push(line());
  const caret = view.caret ?? view.input.length;
  const prefix = "› " + view.input.slice(0, caret) + "▏";
  const input = textLines(prefix + view.input.slice(caret), size);
  const available = height - out.length;
  const start = Math.max(0, textLines(prefix, size).length - available);
  return [...out, ...input.slice(start, start + available).map(s => line(s, [], true))];
}

function saveScope(editor: SaveEditor) {
  return editor.scope === "project" ? "Project scope" : "User scope";
}

function saveEditor(editor: SaveEditor, size: number, height: number): Line[] {
  const out: Line[] = [];
  if (height >= 3) {
    const folder = editor.scope === "user" ? "~/.claude/workflows/" : ".claude/workflows/";
    const name = editor.name.trim();
    out.push(line(ink(folder + (name ? name + ".js" : ""), "muted")));
  }
  if (height > 1) out.push(line(ink("Workflow name", "accent", true)));
  const input = textLines("› " + editor.name + "▏", size);
  return [...out, ...input.slice(out.length - height).map((s) => line(s, [], true))];
}

function shortcuts(view: View, size: number, selected?: Row): string[] {
  const record = view.snapshot?.record;
  if (view.save) return ["Enter Save", "Tab Scope", "Esc Cancel"];
  const save = saveTarget(view)?.status === "completed" ? ["s Save"] : [];
  if (view.page === "history") {
    const nav = view.history.length ? ["↑↓ Select", "↵ Open"] : [];
    return [...nav, ...save, "n Ask", "m Models", "d Demo", "? Help", "q Close"];
  }
  if (view.page === "compose") {
    const options = parallelQuestion(view) ? ["F8 Limit", "F9 Size"] : [];
    if (size < 32) return ["↵ Review", "F2 Models", "F7 Mode", ...options, "Tab Role", "Esc Back"];
    return ["Enter Review", "F2 Models", "Tab Role", "F7 Mode", ...options, "Esc Discard"];
  }
  const agent = canControlAgent(view, selected?.agent) ? ["x Stop agent", "r Restart agent"] : [];
  if (view.page === "tree" && record) {
    const action = view.agentList ? undefined : runAction(view, selected?.agent);
    const actions = [...agent];
    if (action === "cancel") actions.push("x Cancel run");
    if (action === "resume") actions.push("r Resume run", ...save);
    if (record.status === "running" && view.control && view.control !== "cancelling")
      actions.push(view.control === "paused" ? "p Continue" : "p Pause");
    const open = selected?.agent
      ? "↵ Details"
      : view.agentList ? undefined
      : selected && view.collapsed.has(selected.label)
        ? "↵ Expand"
        : "↵ Fold";
    const nav = selected && open ? [open] : [];
    if (size < 39) return [...actions, ...nav, "m Models", "Esc Runs", "? Help", "o Output", "l Logs", "f Filter"];
    return [
      ...(selected ? ["↑↓ Select", ...nav] : []),
      ...actions,
      "m Models",
      ...(record.status === "running" ? [view.following ? "a Unfollow" : "a Follow"] : []),
      ...(size >= 64 && view.snapshot!.phases.length > 1 ? ["[] Phase"] : []),
      "o Output",
      "l Logs",
      "f Filter",
      "Esc Runs",
      "? Help",
    ];
  }
  if (view.page === "help") return ["↑↓ Scroll", "Esc Back"];
  const nav = view.page === "agent" ? ["[ Prev", "] Next", "m Models"] : [];
  return [...nav, ...agent, ...save, "↑↓ Scroll", ...(size >= 40 ? ["PgUp PgDn"] : []), "Esc Back", "? Help"];
}

function keyRows(labels: string[], size: number, balance = true): Line[] {
  const groups: string[][] = [[]];
  for (const label of labels) {
    const group = groups.at(-1)!;
    if (width([...group, label].join("  ")) > size) groups.push([label]);
    else group.push(label);
  }
  // Balance the final rows rather than leaving a single key on its own.
  const last = groups.at(-1)!;
  const prev = groups.at(-2);
  while (balance && prev && prev.length > last.length + 1 && width([prev.at(-1), ...last].join("  ")) <= size) {
    last.unshift(prev.pop()!);
  }
  return groups.map((group) => {
    const gap = width(group.join("   ")) <= size ? "   " : "  ";
    return line(
      group.flatMap((label, i) => {
        const space = label.indexOf(" ");
        return [ink((i ? gap : "") + label.slice(0, space), "success", true), label.slice(space)];
      }),
    );
  });
}

function footer(view: View, size: number, status: Line, rule: Line, selected?: Row): Line[] {
  if (view.confirm) {
    const prompts = {
      cancel: "Cancel entire run?",
      resume: "Resume entire run with cached results?",
      launch: parallelQuestion(view) ? "Send task with up to " + view.maxAgents + " calls?" : "Send this task to Codex?",
    };
    const action = view.confirm;
    const question =
      typeof action === "object"
        ? (action.action === "stop" ? "Stop" : "Restart") + " agent " + action.index + " only?"
        : prompts[action];
    const prompt = wrap(question, size);
    const last = prompt.pop()!;
    const choice = ink("y / n", "success", true);
    const lines = prompt.map((s) => line(ink(s, "warn", true)));
    if (width(last) + 7 <= size) lines.push(line(ink(last, "warn", true), choice));
    else lines.push(line(ink(last, "warn", true)), line(choice));
    return [line(), rule, ...lines].slice(-3);
  }
  const keys = keyRows(shortcuts(view, size, selected), size);
  if (view.message) status = line(ink(view.message, "warn", true));
  return [rule, status, ...keys.slice(0, view.message ? 2 : 3)].slice(-3);
}

function runNotice(view: View): Line | undefined {
  if (view.confirm || view.save || view.page === "compose") return;
  const now = Date.now();
  if (view.notices[0]?.until && view.notices[0].until <= now) view.notices.shift();
  const notice = view.notices[0];
  if (!notice) return;
  notice.until ??= now + 5_000;
  const { state, runId, name } = notice;
  if (view.page === "tree" && view.snapshot?.record.runId === runId && name === "ask" && state === "completed")
    return line(ink("Answer ready · Press o for full output", "success", true));
  const label = state.charAt(0).toUpperCase() + state.slice(1);
  return line([ink(label, tone(state.replace(/^resume /, "")), true), " · " + runId + " · " + name]);
}

function keywordHint(view: View): string {
  if (view.page !== "compose" || view.ultra || !hasUltracodeKeyword(view.input, view.keyword)) return "";
  return view.ignoreKeyword ? "Direct this turn · Alt+W to restore" : "Workflow requested · Alt+W to ignore";
}

function heading(view: View, size: number, rule: Line): Line[] {
  const title = ink("Codex  /  Workflows", "accent", true);
  const manual = process.env.CODEX_ULTRA_MANUAL && size > 54 ? " · manual ask" : "";
  const keyword = view.page === "compose" && !view.ultra && parallelQuestion(view);
  const scope = keyword ? "keyword" : view.session ? "session" : "";
  const mode = ink(
    (view.ultra || keyword ? "Ultracode ON" : "Ultracode OFF") + (scope && size >= 54 ? " · " + scope : manual),
    view.ultra || keyword ? "success" : "muted",
    true,
  );
  const toggle = view.page !== "compose" && !view.confirm && !view.save;
  const notice = keywordHint(view) ? line(ink(keywordHint(view), "accent")) : runNotice(view);
  if (size < 38) return [notice ?? line(title), line(mode, toggle ? ink("F7 / u", "muted") : "")];
  const hint = !toggle ? "" : size >= 42 ? "   F7 / u" : size >= 38 ? "  F7" : "";
  return [line(title, [mode, ink(hint, "muted")]), notice ?? rule];
}

function paneFrame(view: View, columns: number, height: number, color: boolean): string | undefined {
  if (!view.panes || !view.snapshot || view.save || columns < 62 || height < 7 ||
      (view.page !== "tree" && view.page !== "agent")) return;
  const { record, agents } = view.snapshot;
  const { spacious, margin, room, width } = paneLayout(columns, height);
  const { done, total } = progress(agents);
  const state = view.control ?? runState(record);
  const filter = view.following ? "Following" : view.filter === "all" ? "" : stateLabel(view.filter);
  const header = [
    ...(spacious ? [line("━".repeat(width)), line()] : []),
    line(ink(record.name, "normal", true), ink([record.fakeAgent && "simulated", filter].filter(Boolean).join(" · "), "muted")),
    line(ink(taskName(record) === record.name ? record.description || record.name : taskName(record), "muted"), ink(done + "/" + total + " agents · " + elapsed(record) + " · " + (spacious && state === "completed" ? "done" : state), spacious ? "muted" : tone(state))),
    ...(spacious ? [line()] : []),
  ];
  const selected = rows(view)[view.cursor];
  const agentsFocused = inAgentList(view, selected);
  const canControl = canControlAgent(view, selected?.agent);
  const filterKey = view.filter === "all" ? "f Filter" : "f " + stateLabel(view.filter);
  const keys = view.page === "agent"
    ? ["↑↓ Agent", "j/k Scroll", view.expanded ? "↵ Collapse" : "↵ Expand", "Esc Back"]
    : agentsFocused ? ["↑↓ Agents", "↵ Details", filterKey, "Esc Back"]
      : ["↑↓ Phases", "↵ Agents", "Esc Runs"];
  if (canControl) keys.push("x Stop agent", "r Restart agent");
  if (!agentsFocused && view.page === "tree" && runAction(view, selected?.agent) === "cancel")
    keys.push("x Cancel run");
  if (record.status === "running" && view.control && view.control !== "cancelling")
    keys.push(view.control === "paused" ? "p Continue" : "p Pause");
  if (record.status === "completed") keys.push("s Save");
  keys.push("m Models");
  if (view.page === "tree") keys.push("o Output");
  keys.push("? Help");
  const notice = view.message ? line(ink(view.message, "warn")) : runNotice(view);
  const tail = view.confirm
    ? footer(view, width, line(), line(), selected).slice(-1)
    : [notice ?? keyRows(keys, width, false)[0]!];
  const render = (row: Line) => paint(row, width, color, true);
  return [...header.map(render), ...workflowPanes(view, width, room + 2, color), ...(spacious ? [""] : []), ...tail.map(render)]
    .map(s => " ".repeat(margin) + s).join("\r\n");
}

function modelFrame(view: View, editor: ModelEditor, columns: number, height: number, color: boolean): string {
  if (columns < 24 || height < 5) return fit("Enlarge terminal", columns);
  const size = columns - 2;
  const choice = currentChoice(editor);
  const fallback = editor.target === "all" ? "Default" : "Inherit";
  const field = (key: ModelEditor["field"], label: string, value: string) => {
    const active = editor.field === key;
    return line([ink(active ? "› " : "  ", "accent", true), ink(label.padEnd(size < 32 ? 7 : 12), "muted"),
      ink(value, active ? "success" : "normal", active)], ink(size < 32 ? "‹›" : "‹   ›", "accent", true), active);
  };
  const items = [
    line(ink(size >= 37 ? "Codex models & effort" : "Codex", "normal", true), ink("New runs only", "muted")),
  ];
  if (height >= 7) items.push(line(ink("Project · " + (width(view.project) + 10 <= size ? view.project : path.basename(view.project)), "muted")));
  if (height >= 9) items.push(line());
  items.push(
    field("target", size < 32 ? "Scope" : "Apply to", targetName(editor.target)),
    field("model", "Model", choice.model ?? fallback),
    field("effort", "Effort", choice.effort ?? fallback),
  );
  if (height >= 8) {
    const hint = editor.target === "all" ? "Individual overrides take priority over these defaults."
      : /^\d+$/.test(editor.target) ? "Agent numbers follow call order in each new run."
      : "Matches this exact " + (editor.target.startsWith("label:") ? "label" : "phase") + " in each new run.";
    items.push(line(ink(hint, "muted")));
  }
  if (height >= 10) items.push(line());
  if (view.message) items.push(line(ink(view.message, "warn")));
  const keys = size >= 54 ? ["↑↓ Field", "←→ Change", "r Reset", "Enter Save", "Esc Cancel"]
    : ["↑↓ ←→", "↵ Save", "Esc Back", "r Reset"];
  items.push(...keyRows(keys, size).slice(0, height - items.length));
  return items.map(item => " " + paint(item, size, color, true)).join("\r\n");
}

export function frame(view: View, columns: number, height: number, color: boolean): string {
  if (view.models) return modelFrame(view, view.models, columns, height, color);
  const panes = paneFrame(view, columns, height, color);
  if (panes) return panes;
  if (columns < 24 || height < 7) return fit("Enlarge terminal", columns);
  const pad = columns >= 65 ? 2 : 1;
  const size = columns - pad * 2;
  const room = height - 6;
  const rule = line(ink("─".repeat(size), "rule"));
  const top = heading(view, size, rule);
  const { page, snapshot } = view;
  const all = page === "tree" || page === "agent" ? rows(view) : [];
  const project = path.basename(view.project) || view.project;
  let status = line(ink(width(view.project) <= size ? view.project : project, "muted"));
  let items: Line[] = [];
  let body: string[] = [];
  if (view.save) {
    top.push(line(ink("Save workflow", "normal", true), ink(saveScope(view.save), "muted")));
    items = saveEditor(view.save, size, room);
    status = line(ink("Name without extension", "muted"));
  } else if (page === "history") {
    const title = "Recent runs  " + view.history.length;
    top.push(
      line(ink(title, "normal", true), ink(width(project) + title.length + 3 <= size ? project : "", "muted")),
    );
    items = history(view, size, room);
    const run = view.history[view.cursor];
    if (run) status = line(ink(run.runId, "muted"), ink(view.cursor + 1 + " of " + view.history.length, "muted"));
  } else if (page === "compose") {
    const compact = room < 6 || size < 52;
    const limit = parallelQuestion(view)
      ? (compact ? view.planSize + " · " + view.maxAgents + " max" : "Plan size · " + view.planSize)
      : "";
    const title = size - width(limit) > 12 ? "Ask about " + project : size - width(limit) >= 4 ? "Ask" : "";
    top.push(line(ink(title, "normal", true), ink(limit, "success")));
    items = compose(view, size, room);
  } else {
    if (page === "help") top.push(line(ink("Keyboard shortcuts", "normal", true)));
    else if (snapshot) {
      const { record } = snapshot;
      const state = view.control ?? (record.status === "running" ? "No controller" : runState(record));
      const meta =
        (record.fakeAgent && size >= 44 ? "simulated · " : "") +
        state +
        (size >= 32 ? " · " + elapsed(record) : "");
      top.push(line(ink(taskName(record), "normal", true), ink(meta, tone(state), true)));
      const count = snapshot.agents.length;
      status = line(ink(record.runId, "muted"), ink(count + (count === 1 ? " agent" : " agents"), "muted"));
    } else top.push(line(ink("Loading run…", "muted")));
    if (page === "tree" && snapshot) body = overview(view, all, size, room, color);
    else {
      const content = page === "help" ? help(size) : details(view, size, all[view.cursor]);
      items = visible(view, content, room, false);
      if (content.length > room)
        status = line(
          ink("Lines " + (view.scroll + 1) + "–" + (view.scroll + room) + " of " + content.length, "muted"),
        );
    }
  }
  const render = (item: Line) => paint(item, size, color);
  if (!body.length) body = items.slice(0, room).map(render);
  while (body.length < room) body.push(render(line()));
  return [...top.map(render), ...body, ...footer(view, size, status, rule, all[view.cursor]).map(render)]
    .map((s) => " ".repeat(pad) + s)
    .join("\r\n");
}

// Keep the transcript visible. Reserve two lines for navigation and confirmations
// rather than filling the terminal with the full dashboard's metadata and preview.
export function compactFrame(view: View, columns: number, height: number, color: boolean): string {
  if (view.models) return modelFrame(view, view.models, columns, height, color);
  const panes = paneFrame(view, columns, height, color);
  if (panes) return panes;
  const size = columns - 2;
  if (size < 22 || height < 5) return fit("Enlarge terminal", columns);
  const room = height - (view.confirm ? 4 : 3);
  const { page, snapshot } = view;
  const all = page === "tree" || page === "agent" ? rows(view) : [];
  const selected = all[view.cursor];
  const mode = page === "compose" ? parallelQuestion(view) : view.ultra;
  const label = (mode ? "Ultracode ON" : "Ultracode OFF") + (view.session && size >= 48 ? " · session" : "");
  let title = "Workflows";
  let meta = label;
  let items: Line[];
  let keys: string[];
  if (view.save) {
    title = "Save workflow";
    meta = saveScope(view.save);
    items = saveEditor(view.save, size, room);
    keys = ["↵ Save", "Tab Scope", "Esc Cancel"];
  } else if (page === "history") {
    const count = view.history.length;
    if (count && size >= 37) title += "  " + (view.cursor + 1) + "/" + count;
    items = count ? history(view, size, Math.min(room, 6)) : [
      line(ink("No workflows yet", "muted")),
      line([ink("› ", "accent", true), "Ask about " + path.basename(view.project)], ink("Enter", "success"), true),
    ];
    keys = count ? ["↑↓ Select", "↵ Open", "n Ask", "d Demo"] : ["n Ask", "d Offline demo"];
    keys.push("m Models", "u Mode", "z Expand", "? Help", "Esc Close");
  } else if (page === "compose") {
    title = view.design ? "Design question" : "Ask";
    meta = mode ? view.planSize + " · " + view.maxAgents + " max" : "Direct";
    if (room >= 4) {
      const rule = line(ink("─".repeat(size), "rule"));
      const prefix = "› " + view.input.slice(0, view.caret ?? view.input.length) + "▏";
      const input = textLines(prefix + view.input.slice(view.caret ?? view.input.length), size);
      const start = Math.max(0, textLines(prefix, size).length - (room - 2));
      const lines = input.slice(start, start + room - 2).map(s => {
        const match = mode && hasUltracodeKeyword(view.input) && workflowRequest(s.slice(s.startsWith("› ") ? 2 : 0), undefined, view.keyword);
        if (!match) return line(s);
        const at = match.index + (s.startsWith("› ") ? 2 : 0);
        return line([s.slice(0, at), ink(match[0], "accent", true), s.slice(at + match[0].length)]);
      });
      items = [rule, ...lines, rule];
      title += " · " + usage(view);
    } else items = compose(view, size, room);
    keys = shortcuts(view, size);
  } else if (page === "help") {
    title = "Shortcuts";
    items = visible(view, help(size), room, false);
    keys = ["↑↓ Scroll", "Esc Back"];
  } else {
    const record = snapshot?.record;
    title = record ? taskName(record) : "Loading…";
    if (record) meta = (record.fakeAgent ? "simulated · " : "") + (view.control ?? runState(record));
    if (page === "tree" && snapshot) {
      items = tree(view, all, size, room);
      keys = view.agentList
        ? ["↑↓ Agents", ...(selected?.agent ? ["↵ Details"] : []), "f Filter", "m Models", "o Output"]
        : ["↑↓ Select", selected?.agent ? "↵ Details" : "↵ Fold", "m Models", "o Output"];
      if (record?.status === "running") keys.push(view.following ? "a Unfollow" : "a Follow");
      keys.push("z Expand", "? Help", "Esc Back");
    } else {
      items = visible(view, details(view, size, selected, true), room, false);
      keys = [...(page === "agent" ? ["[ ] Agents", "m Models"] : []), "↑↓ Scroll", "z Expand", "Esc Back"];
    }
  }
  const hint = keywordHint(view);
  const head = hint && size > 64 ? line(ink(title, "accent", true), ink(hint, "muted"))
    : line(ink(title, "accent", true), ink(meta, meta === label && mode ? "success" : "muted"));
  const notice = view.message ? line(ink(view.message, "warn", true)) : hint && size <= 64 ? line(ink(hint, "accent")) : runNotice(view);
  if (process.env.CODEX_ULTRA_SESSION === "1") keys = keys.filter(key => key !== "z Expand");
  const tail = view.confirm
    ? footer(view, size, line(), line(), selected).slice(-3)
    : [...(notice ? [notice] : []), ...keyRows(keys, size).slice(0, notice ? 1 : 2)];
  return [head, ...items.slice(0, room), ...tail]
    .map(item => " " + paint(item, size, color, true))
    .join("\r\n");
}
