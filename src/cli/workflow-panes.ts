import width from "string-width";
import type { AgentRow } from "./snapshot.js";
import { fit, icon, progress, rows, stateLabel, valueText, wrap, type Row, type View } from "./terminal-view.js";

type Style = (text: string, code: string) => string;
const stateColors = new Map([
  ["started", "36"], ["completed", "32"], ["cached", "32"], ["failed", "31"], ["skipped", "33"],
]);

function padded(text: string, size: number): string {
  return text + " ".repeat(Math.max(0, size - width(text)));
}

function rule(size: number, caption = "", end = false): string {
  const text = caption ? " " + fit(caption, size - 2) + " " : "";
  const bar = "─".repeat(size - width(text));
  return end ? bar + text : text + bar;
}

function tokens(agent: AgentRow, compact = false): string {
  if (!agent.usage) return "";
  // Cached and cache-write input are already included in input.
  const n = agent.usage.input + agent.usage.output;
  if (!Number.isFinite(n) || n < 0) return "";
  return (n >= 1000 ? (n / 1000).toFixed(1) + "k" : n) + (compact ? " tok" : n === 1 ? " token" : " tokens");
}

function duration(agent: AgentRow): string {
  const live = agent.state === "started" && agent.startedAt !== undefined ? Date.now() - agent.startedAt : undefined;
  const ms = agent.durationMs ?? live;
  if (ms === undefined || !Number.isFinite(ms)) return "";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

function phaseLine(row: Row, size: number, active: boolean, focused: boolean, ordinal: number, style: Style): string {
  const { done, total, state } = progress(row.agents);
  const mark = state === "completed" || state === "failed" ? style(icon(state), active ? "94" : stateColors.get(state) ?? "2") : String(ordinal);
  const count = fit(done + "/" + total, size - 6);
  const cells = Math.max(1, size - width(count) - 3 - width(mark));
  const label = padded(fit(row.label, cells - 1), cells);
  return (focused ? style("❯ ", "94") : "  ") + mark + " " + (active ? style(label + count, "94") : label + style(count, "2"));
}

function modelInfo(agent: AgentRow, size: number, usage = "", compact = false): string {
  const effort = fit(agent.effort ?? "", 10);
  const suffix = [effort, usage].filter(Boolean).join(" · ");
  const separator = compact && effort ? " " : " · ";
  const model = fit(agent.model || agent.backend || "", size - (suffix ? width(suffix) + width(separator) : 0));
  return fit([model, suffix].filter(Boolean).join(separator), size);
}

function agentList(agents: AgentRow[], selected: AgentRow | undefined, size: number, height: number,
  details: boolean, style: Style): string[] {
  if (!agents.length) return ["No agents"];
  const start = Math.max(0, agents.findIndex(a => a === selected) - height + 1);
  const visible = agents.slice(start, start + height);
  const times = visible.map(a => details ? "" : fit(duration(a), 10));
  const timeWidth = Math.max(...times.map(time => width(time)));
  const available = size - 4 - (timeWidth ? timeWidth + 1 : 0);
  const labels = visible.map(a => fit(a.label, available));
  const compact = size < 50;
  const minimumLabel = compact ? 8 : 10;
  const info = visible.map(a => details ? "" : modelInfo(a, available - minimumLabel - 1, tokens(a, compact), compact));
  const metaWidth = Math.max(...info.map(s => width(s)));
  const labelWidth = Math.min(Math.max(...labels.map(s => width(s))), available - metaWidth - (metaWidth ? 1 : 0));
  return visible.map((a, i) => {
    const active = a === selected;
    const cursor = active ? style("❯ ", "94") : "  ";
    const mark = style(icon(a.state), stateColors.get(a.state) ?? "2");
    const label = padded(fit(labels[i]!, labelWidth), labelWidth);
    const meta = info[i] ? " " + info[i] : "";
    const content = active ? style(label + meta, "94") : label + style(meta, "2");
    const time = times[i]!;
    return cursor + mark + " " + padded(content, size - 4 - width(time)) + style(time, active ? "94" : "2");
  });
}

function agentDetails(view: View, agent: AgentRow, size: number, style: Style): string[] {
  const state = stateColors.has(agent.state) ? stateLabel(agent.state) : "unknown";
  const status = icon(agent.state) + " " + state[0]!.toUpperCase() + state.slice(1);
  const info = modelInfo(agent, size - width(status) - 3);
  const lines = [style(status, "1;" + (stateColors.get(agent.state) ?? "39")) + style(info ? " · " + info : "", "2")];
  const calls = view.activity.filter(item => !item.endsWith(" tokens")).length;
  const tools = calls ? String(calls) + (calls === 6 ? "+" : "") + (calls === 1 ? " tool call" : " tool calls") : "";
  const metrics = [tokens(agent), tools, duration(agent)].filter(Boolean).join(" · ");
  if (metrics) lines.push(style(fit(metrics, size), "2"));

  function heading(title: string, note = "") {
    lines.push("", style(title, "1") + style(fit(note, size - width(title)), "2"));
  }
  function block(title: string, value: unknown) {
    if (value === undefined || value === "") return;
    const parts = wrap(valueText(value), size - 2, false);
    const collapse = title === "Outcome" && !view.expanded && parts.length > 12;
    heading(title, collapse ? " · " + parts.length + " lines · ↵ expand" : "");
    for (const part of collapse ? parts.slice(0, 12) : parts) {
      const painted = typeof value === "object" ? part.replace(/"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null|-?\d+(?:\.\d+)?)\b/gu,
        (token, offset) => style(token, token.startsWith('"') ? /^\s*:/.test(part.slice(offset + token.length)) ? "94" : "32" : "33")) : part;
      lines.push("  " + painted);
    }
    if (collapse) lines.push(style("  … " + (parts.length - 12) + " more lines", "2"));
  }

  if (agent.prompt) {
    const prompt = wrap(valueText(agent.prompt), size - 2, false);
    const visible = view.expanded ? prompt : prompt.slice(0, 2);
    const extra = prompt.length - visible.length;
    heading("Prompt", " · " + prompt.length + (prompt.length === 1 ? " line" : " lines") + (extra ? " · ↵ expand" : ""));
    for (const part of visible) lines.push("  " + style(part, "2"));
    if (extra) lines.push(style("  … " + extra + (extra === 1 ? " more line" : " more lines"), "2"));
  }
  if (view.activity.length) {
    heading("Activity", view.expanded ? "" : " · ↵ expand");
    for (const event of view.expanded ? view.activity : view.activity.slice(-2)) {
      const parts = view.expanded ? wrap(event, size - 4) : [fit(event, size - 4)];
      parts.forEach((part, i) => lines.push((i ? "    " : "  " + style("● ", "32")) + style(part, "2")));
    }
  }
  block("Error", agent.error);
  block("Outcome", agent.result ?? (agent.state === "started" ? "Still running…" : undefined));
  block("Session", agent.sessionId);
  return lines;
}

export function paneLayout(columns: number, height: number) {
  const spacious = height >= 20 && columns >= 100;
  const margin = spacious ? 2 : 1;
  const first = spacious ? 7 : 4;
  return { spacious, margin, first, room: height - first - (spacious ? 2 : 1), width: columns - 2 * margin };
}

export function paneRail(columns: number, detail: boolean): number {
  return Math.max(detail ? 18 : 15, Math.round(columns * (detail ? 0.244 : 0.133)) - 3);
}

export function workflowPanes(view: View, columns: number, height: number, color: boolean): string[] {
  const style: Style = (text, code) => color && text ? "\x1b[" + code + "m" + text + "\x1b[0m" : text;
  const all = rows(view);
  const current = all[view.cursor];
  const selected = current?.agent;
  const detail = view.page === "agent" && selected;
  const phases = all.filter(row => !row.agent);
  const phase = phases.find(row => row.agents === current?.agents);
  const agents = current?.agents ?? [];
  const filtered = view.filter !== "all" && view.panes;
  const group = phase ? phase.label + " · " + (filtered
    ? "showing " + agents.length + " " + stateLabel(view.filter)
    : agents.length + (agents.length === 1 ? " agent" : " agents")) : "Agents";
  // Three vertical rules and one cell of padding on each side of each pane.
  const left = paneRail(columns, !!detail);
  const right = columns - left - 7;
  const room = height - 2;
  const start = Math.max(0, phases.findIndex(row => row === phase) - room + 1);
  const totals = filtered ? new Map(rows({ ...view, filter: "all" }).filter(row => !row.agent).map(row => [row.label, row])) : undefined;
  const menu = detail
    ? agentList(agents, selected, left, room, true, style)
    : phases.slice(start, start + room).map((row, i) => phaseLine(totals?.get(row.label) ?? row, left, row === phase, row === current && !view.agentList, start + i + 1, style));
  const content = detail ? agentDetails(view, detail, right, style)
    : current ? agentList(agents, selected, right, room, false, style)
    : [view.filter === "all" ? "No agents yet" : "No matching agents"];
  const offset = detail ? Math.max(0, Math.min(view.scroll, content.length - room)) : 0;
  if (detail) view.scroll = offset;
  const range = content.length > room
    ? (offset + 1) + "–" + (offset + room) + " of " + content.length + (offset + room < content.length ? " ↓" : " ↑")
    : "";
  const top = "╭" + rule(left + 2, detail ? group : "Phases") + "┬" + rule(right + 2, detail ? detail.label : group) + "╮";
  const bottom = "╰" + rule(left + 2) + "┴" + rule(right + 2, range, true) + "╯";
  const body = Array.from({ length: room }, (_, i) =>
    "│ " + padded(menu[i] ?? "", left) + " │ " + padded(content[offset + i] ?? "", right) + " │");
  return [top, ...body, bottom];
}
