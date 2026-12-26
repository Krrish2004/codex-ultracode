import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import width from "string-width";
import { newView, rows, type View } from "../src/cli/terminal-view.js";
import { workflowPanes } from "../src/cli/workflow-panes.js";

function sample(): View {
  return {
    ...newView(), page: "tree",
    snapshot: {
      record: { runId: "test", name: "docs", source: "scriptPath", status: "completed", startedAt: 1 },
      phases: ["Read", "Compare", "Publish"], logs: [],
      agents: [
        { key: "1", index: 1, phase: "Read", label: "Guide", state: "completed", model: "Sol", effort: "high",
          prompt: "first\nsecond\nthird\nfourth", result: "guide summary",
          usage: { input: 70000, cachedInput: 5000, cacheWrite: 0, output: 1600 } },
        { key: "2", index: 2, phase: "Read", label: "Notes", state: "cached" },
        { key: "3", index: 3, phase: "Compare", label: "Review", state: "failed", error: "Offline" },
      ],
    },
  };
}

test("a phase lists its own agents, respects filtering, and reports only recorded usage", () => {
  const view = sample();
  const pane = workflowPanes(view, 136, 9, false).join("\n");
  assert.match(pane, /╭ Phases .*┬ Read · 2 agents /);
  assert.match(pane, /Read +2\/2/);
  assert.match(pane, /❯ ✓ Read/);
  view.cursor = 1;
  assert.match(workflowPanes(view, 136, 9, false).join("\n"), /❯ ✓ Guide +Sol · high · 71.6k tokens/);
  view.cursor = 0;
  assert.doesNotMatch(pane, /❯ ✓ Guide/);
  assert.match(pane, /Notes/);
  assert.doesNotMatch(pane, /Review|tool calls/);
  view.filter = "failed";
  const filtered = workflowPanes(view, 80, 6, false).join("\n");
  assert.match(filtered, /Compare · 1 agent /);
  assert.match(filtered, /Review/);
  assert.doesNotMatch(filtered, /Guide|tokens/);
  view.filter = "started";
  assert.match(workflowPanes(view, 80, 6, false).join("\n"), /No matching agents/);
});

test("detail keeps the selected agent visible and expands its prompt and activity independently of scroll", () => {
  const view = sample();
  view.page = "agent";
  view.cursor = 1;
  view.activity = ["Read · returned", "Search · completed", "Edit · recorded"];
  const preview = workflowPanes(view, 136, 24, false).join("\n");
  assert.match(preview, /╭ Read · 2 agents .*┬ Guide /);
  assert.match(preview, /✓ Completed · Sol · high/);
  assert.match(preview, /Prompt · 4 lines .*expand/);
  assert.match(preview, /… 2 more lines/);
  assert.match(preview, /Outcome.*\n.*guide summary/);
  assert.doesNotMatch(preview, /third|Read · returned/);
  view.expanded = true;
  const full = workflowPanes(view, 136, 24, false).join("\n");
  assert.match(full, /third/);
  assert.match(full, /Read · returned/);
  view.scroll = 10000;
  const end = workflowPanes(view, 80, 5, false);
  assert.match(end.join("\n"), /guide summary/);
  assert.match(end.at(-1)!, /of \d+ ↑/);
  assert.ok(view.scroll > 0 && view.scroll < 10000);
  view.cursor = rows(view).findIndex(row => row.agent?.index === 3);
  assert.match(workflowPanes(view, 80, 6, false).join("\n"), /Offline/);
});

test("wide labels, embedded controls, and long lists stay within both panes", () => {
  const view = sample();
  const label = "👩🏽‍💻文\n\x1b[2J".repeat(30);
  view.snapshot!.agents = Array.from({ length: 15 }, (_, i) => ({
    key: String(i), index: i + 1, phase: "Read", label: "agent" + i + label, state: "completed",
    prompt: label, model: label, result: label,
  }));
  view.cursor = 15;
  for (const page of ["tree", "agent"] as const) {
    view.page = page;
    for (const columns of [60, 81, 136]) {
      const lines = workflowPanes(view, columns, 4, true);
      assert.equal(lines.length, 4);
      assert.match(lines.join(""), /agent14/);
      for (const line of lines) {
        assert.equal(width(stripVTControlCharacters(line)), columns);
        assert.doesNotMatch(line, /\r|\n|\x1b\[2J|\x1b\[48;/);
      }
    }
  }
});

test("time appears only for measured calls or a running call with a start time", t => {
  t.mock.method(Date, "now", () => 16000);
  const view = sample();
  const snap = view.snapshot!;
  snap.record.status = "running";
  snap.agents[0]!.durationMs = 9400;
  snap.agents[1]!.startedAt = 1000;
  let overview = workflowPanes(view, 80, 6, false);
  assert.match(overview[1]!, /Guide .* 9s │$/);
  assert.doesNotMatch(overview[2]!, /\ds │$/);
  snap.agents[1]!.state = "started";
  overview = workflowPanes(view, 80, 6, false);
  assert.match(overview[2]!, /Notes .* 15s │$/);
  assert.match(workflowPanes(view, 60, 6, false)[1]!, /Guide +Sol high · 71.6k tok +9s │$/);
  view.page = "agent";
  view.cursor = 1;
  assert.match(workflowPanes(view, 80, 6, false)[2]!, /71.6k tokens · 9s/);
});

test("details tolerate saved agent entries with absent or unrecognized status", () => {
  const view = sample();
  view.page = "agent";
  view.cursor = 1;
  const agent = view.snapshot!.agents[0]!;
  Reflect.deleteProperty(agent, "state");
  assert.match(workflowPanes(view, 80, 6, false)[1]!, /Unknown/);
  Object.assign(agent, { state: "invalid\x1b[2J" });
  assert.doesNotMatch(workflowPanes(view, 80, 6, true).join(""), /\x1b\[2J/);
});
