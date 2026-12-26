import { stripVTControlCharacters } from "node:util";
import width from "string-width";
import { move, rows, type View } from "./terminal-view.js";
import { paneLayout, paneRail } from "./workflow-panes.js";
import type { PointerEvent } from "./mouse-input.js";

// Use the same clamped offsets as the renderer. Coordinates inside the frame are one based.
export function point(view: View, event: PointerEvent, frame: string, columns: number, height: number, compact: boolean): string | undefined {
  const { x, y, kind } = event;
  const lines = frame.split("\r\n");
  if (y < 1 || y > lines.length || x < 1 || x > columns) return;
  if (kind === "back") return "escape";
  const text = stripVTControlCharacters(lines[y - 1]!);
  const layout = paneLayout(columns, height);
  const wheel = kind === "up" ? -1 : kind === "down" ? 1 : 0;
  if (view.confirm) {
    if (wheel || y !== lines.length) return;
    const prompt = text.lastIndexOf("y / n");
    if (prompt < 0) return;
    const offset = x - 1 - width(text.slice(0, prompt));
    return offset === 0 ? "y" : offset === 4 ? "n" : undefined;
  }
  if (view.models) {
    const first = 2 + Number(height >= 7) + Number(height >= 9);
    const field = (["target", "model", "effort"] as const)[y - first];
    if (field) {
      view.models.field = field;
      if (wheel) return wheel < 0 ? "left" : "right";
      if (columns < 34 && x >= columns - 2) return x === columns - 2 ? "left" : "right";
      if (columns >= 34 && x >= columns - 5) return x < columns - 3 ? "left" : "right";
      return;
    }
    if (wheel) return kind;
  }
  if (wheel) {
    if (view.save || view.page === "compose") return;
    if (view.page === "agent" && view.panes && x <= paneRail(layout.width, true) + layout.margin + 3) return kind;
    move(view, wheel * (view.page === "tree" || view.page === "history" ? 1 : 3));
    return;
  }

  // Match only the known shortcuts in the footer, never the workflow content above it.
  if (y === lines.length || (y === lines.length - 1 && /^\s*(↑↓|↵|Enter |n Ask|F2 |Tab Role|m Models)/u.test(text))) {
    const labels = /(?:^| {2,})(↵|Enter|Esc|F[2789]|Tab|[nmdusazofr?]) ([^ ]+(?: [^ ]+)*)/gu;
    for (const match of text.matchAll(labels)) {
      const start = width(text.slice(0, match.index)) + 1;
      if (x < start || x >= start + width(match[0])) continue;
      const key = match[1]!;
      if (key === "Enter" || key === "↵") return "return";
      if (key === "Esc") return "escape";
      return key.toLowerCase();
    }
  }
  if (view.models || view.save) return;
  if (view.page === "history") {
    if (!view.history.length) return y === (compact ? 3 : 5) ? "return" : undefined;
    const room = height - (compact ? 3 : 6);
    const header = columns - (!compact && columns >= 65 ? 4 : 2) >= 52 && room >= 4;
    const first = (compact ? 2 : 4) + Number(header);
    const index = view.offset + y - first;
    if (y >= first && y < first + (compact ? Math.min(room, 6) : room) - Number(header) && view.history[index]) {
      view.cursor = index;
      return "return";
    }
  }
  if (view.page === "compose" && text.includes("Alt+W") && (y === 1 || y === lines.length - 1)) return "alt-w";
  if (view.page !== "tree" && view.page !== "agent") return;
  const list = rows(view);
  if (!view.panes) {
    const position = y - (compact ? 3 : 5);
    if (view.page === "tree" && position >= 0 && y <= height - (compact ? 2 : 3) && list[view.offset + position]) {
      move(view, view.offset + position - view.cursor);
      return "return";
    }
    return;
  }
  const room = layout.room;
  const row = y - layout.first;
  if (row < 0 || row >= room) return;
  const detail = view.page === "agent";
  const rail = x <= paneRail(layout.width, detail) + layout.margin + 3;
  if (detail && !rail) return "return";
  const current = list[view.cursor];
  if (!current) return;
  const choices = !detail && rail ? list.filter(item => !item.agent)
    : list.filter(item => item.agent && item.agents === current.agents);
  const active = choices.findIndex(item => rail && !detail ? item.agents === current.agents : item === current);
  const target = choices[Math.max(0, active - room + 1) + row];
  if (!target) return;
  view.agentList = !!target.agent;
  if (!target.agent && view.filter !== "all") {
    view.filter = "all";
    view.cursor = Math.max(0, rows(view).findIndex(row => !row.agent && row.label === target.label));
  } else view.cursor = list.indexOf(target);
  view.activity = [];
  view.scroll = 0;
  view.following = false;
  view.expanded = false;
  return !detail && !rail ? "return" : undefined;
}
