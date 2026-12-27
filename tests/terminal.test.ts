import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import width from "string-width";
import { ProjectMode } from "../src/cli/ultracode.js";
import {
  activate,
  backToParent,
  beginSave,
  cycleFilter,
  cycleMaxAgents,
  editQuestion,
  frame,
  inAgentList,
  move,
  moveAgent,
  movePhase,
  newView,
  requestControl,
  rows,
  textLines,
  toggleFollow,
  updateHistory,
  updateSnapshot,
} from "../src/cli/terminal-view.js";
import { askArgs, editSave } from "../src/cli/terminal.js";
import type { Snapshot } from "../src/cli/snapshot.js";

test("mode is off by default, persists across runs and follows the working tree", async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "data");
  const repo = path.join(root, "project");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  await mkdir(path.join(root, ".git"));
  assert.equal(new ProjectMode(home, repo).root, repo);
  await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await mkdir(path.join(repo, "sub"));
  const mode = new ProjectMode(home, repo);
  assert.equal(await mode.read(), false);
  assert.equal(await mode.change("on"), true);
  assert.equal(await new ProjectMode(home, path.join(repo, "sub")).read(), true);
  assert.equal(await new ProjectMode(home, root).read(), false);
  assert.equal(await mode.change("toggle"), false);
  assert.equal(await mode.change("off"), false);
});

const sample: Snapshot = {
  record: {
    runId: "wf_test",
    name: "Test\x1b[2JCase",
    status: "completed",
    source: "scriptPath",
    startedAt: 1,
    completedAt: 25,
    result: "a final answer",
  },
  phases: ["Scan", "Verify"],
  logs: ["some log"],
  agents: [
    {
      key: "1",
      index: 1,
      phase: "Scan",
      state: "completed",
      label: "Inspect",
      prompt: "Look at the project",
      result: "Found it",
    },
    { key: "2", index: 2, phase: "Verify", state: "failed", label: "Check", error: "Network unavailable" },
  ],
};

const live: Snapshot = {
  ...sample,
  record: { ...sample.record, status: "running" },
  agents: [1, 2].map((index) => ({
    index, key: "shared", label: "Inspect", phase: "Scan", state: "started",
  })),
};

test("follow tracks the latest running call across phases until manual navigation", () => {
  const view = newView();
  view.page = "tree";
  view.filter = "failed";
  view.collapsed.add("Scan");
  updateSnapshot(view, live, "running");
  toggleFollow(view);
  assert.equal(rows(view)[view.cursor]?.agent?.index, 2);
  assert.match(frame(view, 80, 14, false), /Following/);
  const extra = { ...live.agents[1]!, phase: "Verify", index: 3 };
  view.collapsed.add("Verify");
  updateSnapshot(view, { ...live, agents: [...live.agents, extra] }, "running");
  assert.equal(rows(view)[view.cursor]?.agent?.index, 3);
  movePhase(view, "[");
  assert.equal(rows(view)[view.cursor]?.label, "Verify");
  movePhase(view, "[");
  assert.equal(rows(view)[view.cursor]?.label, "Scan");
  movePhase(view, "]");
  updateSnapshot(view, live, "running");
  assert.equal(rows(view)[view.cursor]?.label, "Verify");
  assert.doesNotMatch(frame(view, 80, 14, false), /Following/);
});

test("a follow selection stays pinned during confirmation and on opening details", () => {
  const view = newView();
  view.page = "tree";
  updateSnapshot(view, live, "running");
  toggleFollow(view);
  requestControl(view, "x");
  const more = { ...live, agents: [...live.agents, { ...live.agents[0]!, index: 3 }] };
  assert.equal(updateSnapshot(view, more, "running")?.index, 2);
  assert.deepEqual(view.confirm, { action: "stop", runId: "wf_test", startedAt: 1, index: 2 });
  view.confirm = "";
  activate(view);
  assert.equal(updateSnapshot(view, more, "running")?.index, 2);
  assert.equal(view.page, "agent");
});

test("the question editor shows the effective keyword mode, size and call limit before launch", () => {
  const view = newView();
  view.page = "compose";
  view.keyword = true;
  view.input = "ultracoder is a substring";
  assert.equal(askArgs(view)[2], "direct");
  view.input = "Ultracode compare designs";
  view.planSize = "large";
  assert.equal(askArgs(view)[2], "ultra");
  assert.ok(askArgs(view).includes("--max-agents"));
  assert.deepEqual(askArgs(view).slice(5, 7), ["--size", "large"]);
  const display = frame(view, 80, 16, false);
  assert.match(display, /large/);
  assert.match(display, /F9 Size/);
  assert.match(display, /Up to 6 read-only calls/);
  view.confirm = "launch";
  assert.match(frame(view, 80, 14, false), /up to 6 calls/);
  view.keyword = false;
  assert.equal(askArgs(view)[2], "direct");
});

test("call usage and cumulative run usage stay distinct after replay", () => {
  const view = newView();
  const usage = { input: 100, cachedInput: 30, cacheWrite: 0, output: 10, costUsd: 0.01 };
  view.snapshot = {
    ...sample,
    agents: [{ ...sample.agents[0]!, usage }],
    record: { ...sample.record, usage: { ...usage, input: 300 } },
  };
  view.page = "agent";
  view.cursor = 1;
  assert.match(frame(view, 80, 24, false), /100 in \(30% cached\).*10 out.*\$0.0100/);
  view.page = "result";
  assert.match(frame(view, 80, 24, false), /300 in \(10% cached\)/);
});

test("x and r target a running invocation in the tree and details even when cache keys collide", () => {
  for (const page of ["tree", "agent"] as const) {
    for (const [key, action] of [["x", "stop"], ["r", "restart"]] as const) {
      const view = newView();
      view.page = page;
      updateSnapshot(view, live, "paused");
      view.cursor = 2;
      const output = frame(view, 80, 18, false);
      assert.match(output, /x Stop agent/);
      assert.match(output, /r Restart agent/);
      requestControl(view, key);
      assert.deepEqual(view.confirm, { action, runId: "wf_test", startedAt: 1, index: 2 });
      const prompt = frame(view, 26, 9, false);
      assert.match(prompt, new RegExp(action + " agent 2 only\\?", "i"));
      assert.match(prompt, /y \/ n/);
      updateSnapshot(view, { ...live, phases: ["First", ...live.phases] }, "running");
      assert.equal(view.cursor, 3);
      assert.equal(rows(view)[view.cursor]?.agent?.index, 2);
      assert.ok(view.confirm);
    }
  }
});

test("refresh cancels stale agent confirmations instead of targeting a replacement", () => {
  for (const replacement of [
    { ...live, agents: [live.agents[1]!] },
    { ...live, record: { ...live.record, startedAt: 9 } },
    sample,
  ]) {
    const view = newView();
    view.page = "agent";
    view.filter = "started";
    updateSnapshot(view, live, "running");
    view.cursor = 1;
    requestControl(view, "x");
    assert.ok(view.confirm);
    updateSnapshot(view, replacement, "running");
    assert.equal(view.confirm, "");
    assert.match(view.message, /agent 1/i);
  }
});

test("live child controls never fall through to workflow controls", () => {
  for (const page of ["tree", "agent"] as const) {
    for (const state of ["completed", "cached", "failed", "skipped"] as const) {
      for (const control of ["running", "paused", "cancelling", undefined] as const) {
        const view = newView();
        view.page = page;
        updateSnapshot(view, { ...live, agents: [{ ...live.agents[0]!, state }] }, control);
        view.cursor = 1;
        assert.doesNotMatch(frame(view, 110, 18, false), /x (Stop|Cancel)|r (Restart|Resume)/);
        for (const key of ["x", "r"] as const) {
          requestControl(view, key);
          assert.equal(view.confirm, "");
          assert.equal(view.page, page);
          assert.match(view.message, /Agent 1/);
        }
      }
    }
  }
});

test("phase and finished selections explicitly confirm whole-run cancel and resume", () => {
  const view = newView();
  view.page = "tree";
  updateSnapshot(view, live, "running");
  assert.match(frame(view, 80, 18, false), /x Cancel run/);
  requestControl(view, "x");
  assert.equal(view.confirm, "cancel");
  assert.match(frame(view, 24, 8, false), /Cancel entire run\?/);
  view.confirm = "";
  updateSnapshot(view, sample);
  view.cursor = 1;
  requestControl(view, "r");
  assert.equal(view.confirm, "resume");
  assert.equal(view.page, "result");
  assert.match(frame(view, 24, 8, false), /Resume entire run/);
});

test("a whole-run confirmation cannot carry over to a finished or replaced run", () => {
  const view = newView();
  view.page = "tree";
  updateSnapshot(view, live, "running");
  requestControl(view, "x");
  updateSnapshot(view, sample);
  assert.equal(view.confirm, "");
  requestControl(view, "r");
  assert.equal(view.confirm, "resume");
  updateSnapshot(view, { ...live, record: { ...live.record, startedAt: 9 } }, "running");
  assert.equal(view.confirm, "");
});

test("brackets traverse visible agent details across phases and reset only on a change", () => {
  const view = newView();
  view.page = "tree";
  view.filter = "completed";
  view.collapsed.add("Folded");
  const first = sample.agents[0]!;
  updateSnapshot(view, {
    ...sample,
    phases: ["Scan", "Folded", "Verify"],
    agents: [
      ...sample.agents,
      { ...first, index: 3, phase: "Folded" },
      { ...first, index: 4, phase: "Verify", result: "Last result" },
    ],
  });
  move(view, 1);
  moveAgent(view, "]");
  assert.equal(view.cursor, 1);
  activate(view);
  assert.match(frame(view, 24, 9, false), /\[ Prev\s+\] Next/);
  view.scroll = 2;
  view.activity = ["old agent"];
  moveAgent(view, "[");
  assert.equal(view.scroll, 2);
  moveAgent(view, "]");
  assert.equal(view.page, "agent");
  assert.equal(view.scroll, 0);
  assert.deepEqual(view.activity, []);
  assert.equal(rows(view)[view.cursor]?.agent?.index, 4);
  assert.match(frame(view, 80, 18, false), /Last result/);
  moveAgent(view, "]");
  assert.equal(rows(view)[view.cursor]?.agent?.index, 4);
  moveAgent(view, "[");
  assert.equal(view.cursor, 1);
  view.page = "help";
  const help = frame(view, 110, 40, false);
  assert.match(help, /\[ \/ \].*previous.*next agent/i);
  assert.doesNotMatch(help, /finished agent.*cancel/i);
});

test("detail navigation targets the new invocation and keeps live controls visible", () => {
  const view = newView();
  view.page = "agent";
  updateSnapshot(view, live, "running");
  view.cursor = 1;
  const compact = frame(view, 24, 9, false);
  assert.match(compact, /\[ Prev\s+\] Next/);
  assert.match(compact, /x Stop agent/);
  assert.match(compact, /r Restart agent/);
  moveAgent(view, "]");
  requestControl(view, "r");
  assert.deepEqual(view.confirm, { action: "restart", runId: "wf_test", startedAt: 1, index: 2 });
});

test("history notices cover background completions and failures once without moving focus", (t) => {
  const view = newView();
  const other = { ...live.record, runId: "wf_other" };
  const old = { ...sample.record, runId: "wf_old" };
  let now = 100;
  t.mock.method(Date, "now", () => now);
  updateHistory(view, [old, live.record, other]);
  assert.doesNotMatch(frame(view, 80, 18, false), /Completed ·/);
  view.cursor = 2;
  const failed = { ...other, status: "failed" as const };
  updateHistory(view, [sample.record, failed, old]);
  assert.equal(view.cursor, 1);
  assert.match(frame(view, 80, 18, false), /Completed · wf_test/);
  updateHistory(view, [sample.record, failed, old]);
  now += 10_000;
  assert.match(frame(view, 80, 18, false), /Failed · wf_other/);
  now += 10_000;
  assert.doesNotMatch(frame(view, 80, 18, false), /(Completed|Failed) ·/);
});

test("snapshot notices respect prompts, editors, feedback and retained results", () => {
  const view = newView();
  view.page = "compose";
  view.input = "keep [this]";
  view.ultra = true;
  updateHistory(view, [live.record]);
  updateHistory(view, [{ ...sample.record, lastResume: { status: "failed", at: 7 } }]);
  const compose = frame(view, 28, 8, false);
  assert.match(compose, /keep \[this\]▏/);
  assert.match(compose, /F8/);
  assert.doesNotMatch(compose, /Resume failed/);
  view.confirm = "launch";
  assert.match(frame(view, 80, 18, false), /y \/ n/);
  view.confirm = "";
  view.page = "history";
  beginSave(view, "/project");
  assert.doesNotMatch(frame(view, 80, 18, false), /Resume failed/);
  delete view.save;
  view.message = "Saved workflow";
  const output = frame(view, 80, 18, false);
  assert.match(output, /Saved workflow/);
  assert.match(output, /Resume failed · wf_test/);
});

test("a background notice leaves compact detail navigation and agent controls intact", () => {
  const view = newView();
  view.page = "agent";
  updateSnapshot(view, live, "running");
  view.cursor = 1;
  updateHistory(view, [{ ...live.record, runId: "wf_other" }]);
  updateHistory(view, [{ ...sample.record, runId: "wf_other" }]);
  requestControl(view, "x");
  assert.doesNotMatch(frame(view, 24, 9, false), /Completed ·/);
  view.confirm = "";
  const output = frame(view, 24, 9, false);
  assert.match(output, /Completed · wf_other/);
  assert.match(output, /\[ Prev\s+\] Next/);
  assert.match(output, /x Stop agent/);
  assert.match(output, /r Restart agent/);
  assert.ok(!output.includes("\x1b[2J"));
  assert.equal(output.split("\r\n").length, 9);
});

test("selected run completion notices work outside ask and preserve answer hints", (t) => {
  for (const status of ["completed", "failed", "cancelled"] as const) {
    const view = newView();
    view.page = "logs";
    updateSnapshot(view, live, "running");
    updateSnapshot(view, { ...sample, record: { ...sample.record, status } });
    assert.match(frame(view, 80, 18, false), new RegExp(status + " · wf_test", "i"));
    assert.equal(view.page, "logs");
  }
  const view = newView();
  view.page = "tree";
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const ask = { ...sample.record, name: "ask" };
  updateHistory(view, [live.record]);
  updateSnapshot(view, live, "running");
  updateHistory(view, [ask]);
  updateSnapshot(view, { ...sample, record: ask });
  assert.match(frame(view, 80, 18, false), /Answer ready · Press o/);
  now += 10_000;
  assert.doesNotMatch(frame(view, 80, 18, false), /Answer ready|Completed ·/);
});

test("resuming a run clears its earlier notice and reports the new outcome", () => {
  const view = newView();
  view.page = "tree";
  updateSnapshot(view, live, "running");
  updateSnapshot(view, { ...sample, record: { ...sample.record, name: "ask" } });
  assert.match(frame(view, 80, 18, false), /Answer ready/);
  const resumed = { ...live.record, startedAt: 40, name: "ask" };
  updateSnapshot(view, { ...live, record: resumed }, "running");
  assert.doesNotMatch(frame(view, 80, 18, false), /Answer ready/);
  updateSnapshot(view, { ...sample, record: { ...resumed, status: "failed" } });
  assert.match(frame(view, 80, 18, false), /Failed · wf_test/);
});

test("s offers to save only completed runs and the editor fits small panels", () => {
  const running = newView();
  running.page = "tree";
  updateSnapshot(running, live, "running");
  beginSave(running, "/project");
  assert.equal(running.save, undefined);
  for (const page of ["tree", "result", "history"] as const) {
    const view = newView();
    updateSnapshot(view, sample);
    view.page = page;
    view.history = [sample.record];
    assert.match(frame(view, 80, 16, false), /s Save/);
    beginSave(view, "/project");
    assert.ok(view.save);
    view.save.name = "my-review";
    const output = frame(view, 28, 9, false);
    assert.match(output, /my-review▏/);
    assert.match(output, /Enter Save/);
    assert.match(output, /Esc/);
    assert.ok(output.split("\r\n").every((line) => width(line) <= 28));
  }
});

test("save captures CLI output, lets users correct errors and keeps typed names separate from flags", async () => {
  const view = newView();
  view.page = "result";
  view.snapshot = sample;
  beginSave(view, "/project");
  const calls: string[][] = [];
  const press = (str: string, name = str) => editSave(view, str, { name }, async (file, args) => {
    calls.push([file, ...args]);
    if (calls.length === 1) throw Object.assign(new Error(), { stderr: "error: Invalid name\x1b[2J\n" });
    return { stdout: "Saved workflow quick\n" };
  });
  await press("\r", "return");
  assert.equal(calls.length, 0);
  assert.match(view.message, /name/);
  for (const key of "--user") await press(key);
  await press("\r", "return");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  assert.deepEqual(calls[0], [process.execPath, cli, "save", "--cwd", "/project", "--", "wf_test", "--user"]);
  assert.equal(view.message, "Invalid name");
  assert.equal(view.save?.name, "--user");
  await press("\t", "tab");
  assert.match(frame(view, 80, 16, false), /~\/\.claude\/workflows\/--user\.js/);
  await press("\t", "tab");
  assert.equal(view.save?.scope, "project");
  await press("\t", "tab");
  for (let i = 0; i < 6; i++) await press("\x7f", "backspace");
  for (const key of "quick") await press(key);
  await press("\r", "return");
  assert.deepEqual(calls[1], [process.execPath, cli, "save", "--cwd", "/project", "--user", "--", "wf_test", "quick"]);
  assert.equal(view.save, undefined);
  assert.equal(view.message, "Saved workflow quick");
  beginSave(view, "/project");
  await press("\x1b", "escape");
  assert.equal(view.save, undefined);
  assert.equal(calls.length, 2);
});

test("Ultracode cycles the displayed call budget and passes it to ask without changing the task", () => {
  const view = newView();
  view.page = "compose";
  view.design = true;
  view.input = "compare + and -";
  view.ultra = true;
  for (const limit of [6, 12, 24, 64, 6]) {
    assert.equal(view.maxAgents, limit);
    assert.match(frame(view, 80, 20, false), new RegExp("Up to " + limit + " read-only calls"));
    const compact = frame(view, 28, 8, false);
    assert.match(compact, /F8/);
    assert.match(compact, /compare \+ and -▏/);
    assert.deepEqual(askArgs(view), [
      "ask", "--mode", "ultra", "--max-agents", String(limit), "--size", "medium", "--design", "--", view.input,
    ]);
    cycleMaxAgents(view);
  }
  view.ultra = false;
  assert.match(frame(view, 80, 20, false), /One read-only call/);
  assert.doesNotMatch(frame(view, 80, 20, false), /F8/);
  assert.deepEqual(askArgs(view), ["ask", "--mode", "direct", "--design", "--", view.input]);
});

test("tree selects phases and agent details, filters by status and opens output", () => {
  const view = newView();
  view.snapshot = sample;
  view.page = "tree";
  assert.equal(rows(view).length, 4);
  activate(view);
  assert.equal(rows(view).length, 3);
  activate(view);
  move(view, 1);
  activate(view);
  assert.equal(view.page, "agent");
  assert.match(frame(view, 90, 23, false), /Found it/);
  view.page = "tree";
  view.filter = "failed";
  assert.deepEqual(
    rows(view).map((r) => r.label),
    ["Verify", "Check"],
  );
  view.page = "result";
  assert.match(frame(view, 101, 24, false), /a final answer/);
});

test("wide navigation tracks phases, agents within a phase, and agent details", () => {
  const view = newView();
  view.page = "tree";
  view.panes = true;
  updateSnapshot(view, {
    ...live,
    agents: [...live.agents, { ...live.agents[0]!, index: 3, phase: "Verify" }],
  }, "running");
  assert.match(frame(view, 80, 24, false), /↑↓ Phases/);
  move(view, 1);
  assert.equal(rows(view)[view.cursor]?.label, "Verify");
  move(view, -1);
  activate(view);
  assert.equal(view.page, "tree");
  assert.equal(rows(view)[view.cursor]?.agent?.index, 1);
  assert.match(frame(view, 80, 24, false), /↑↓ Agents/);
  move(view, 1);
  move(view, 1);
  assert.equal(rows(view)[view.cursor]?.agent?.index, 2);
  activate(view);
  assert.equal(view.page, "agent");
  assert.equal(backToParent(view), true);
  assert.equal(view.page, "tree");
  assert.equal(rows(view)[view.cursor]?.agent?.index, 2);

  cycleFilter(view);
  cycleFilter(view);
  assert.equal(view.filter, "failed");
  assert.equal(rows(view)[view.cursor]?.label, "Scan");
  assert.equal(inAgentList(view), true);
  view.panes = false;
  requestControl(view, "x");
  assert.equal(view.confirm, "");
  assert.equal(backToParent(view), true);
  assert.equal(inAgentList(view), false);
  assert.equal(rows(view)[view.cursor]?.label, "Scan");
  assert.equal(backToParent(view), false);
});

test("following selects the newest live agent when a filtered list was empty", () => {
  const view = newView();
  view.page = "tree";
  view.panes = true;
  updateSnapshot(view, { ...sample, record: live.record }, "running");
  activate(view);
  cycleFilter(view);
  assert.equal(rows(view)[view.cursor]?.agent, undefined);
  toggleFollow(view);
  updateSnapshot(view, live, "running");
  assert.equal(rows(view)[view.cursor]?.agent?.index, 2);
});

test("narrow and wide frames fit, with no terminal control sequences from user text", () => {
  const view = newView();
  view.snapshot = sample;
  view.history = [sample.record];
  for (const page of ["history", "tree", "agent", "logs", "result", "help"] as const) {
    view.page = page;
    for (const [w, h] of [
      [30, 9],
      [65, 14],
      [80, 24],
      [110, 28],
      [165, 40],
    ] as const) {
      const raw = frame(view, w, h, true);
      assert.ok(!raw.includes("\x1b[2J"));
      const lines = stripVTControlCharacters(raw).split(/\r?\n/);
      assert.ok(lines.length <= h);
      for (const line of lines) assert.ok(width(line) <= w, line);
    }
  }
  assert.ok(textLines("x 😀 한글 y ⛵", 4).every((line) => width(line) <= 4));
});

test("panel distinguishes a failed resume from the retained result and can recover interrupted runs", () => {
  const view = newView();
  view.snapshot = {
    ...sample,
    record: { ...sample.record, lastResume: { status: "failed", error: "Run stopped", at: 40 } },
  };
  view.page = "result";
  const output = frame(view, 100, 26, false);
  assert.match(output, /Resume failed/);
  assert.match(output, /Run stopped/);
  assert.match(output, /Previous result/);
  view.page = "tree";
  view.activity = ["old agent"];
  move(view, 1);
  assert.deepEqual(view.activity, []);
  view.snapshot = { ...sample, record: { ...sample.record, status: "running" } };
  assert.match(frame(view, 100, 26, false), /No controller/);
  assert.doesNotMatch(frame(view, 100, 26, false), /r Resume/);
  move(view, -1);
  assert.match(frame(view, 100, 26, false), /r Resume/);
  requestControl(view, "r");
  assert.equal(view.confirm, "resume");
  view.confirm = "";
  view.page = "tree";
  view.control = "paused";
  assert.match(frame(view, 100, 26, false), /p Continue/);
});

test("editing joined emoji preserves graphemes", () => {
  const view = newView();
  view.input = "👩👧";
  editQuestion(view, "left");
  editQuestion(view, "insert", "\u200d");
  editQuestion(view, "right");
  assert.equal(view.caret, view.input.length);
  editQuestion(view, "backspace");
  assert.equal(view.input, "");
});

test("Backspace opts out once only at the end of an unquoted workflow request", () => {
  const view = newView();
  view.keyword = true;
  for (const request of ["Ultracode", "Please run a workflow", "Use a dynamic workflow"]) {
    view.input = "`ultracode`. " + request;
    view.caret = view.input.length;
    assert.equal(askArgs(view)[2], "ultra");
    const original = view.input;
    editQuestion(view, "backspace");
    assert.equal(view.input, original);
    assert.equal(askArgs(view)[2], "direct");
    editQuestion(view, "backspace");
    assert.equal(view.input, original.slice(0, -1));
    assert.equal(view.ignoreKeyword, false);
  }
  view.input = "ultracode!";
  view.caret = view.input.length;
  editQuestion(view, "backspace");
  assert.equal(view.input, "ultracode");
  assert.equal(askArgs(view)[2], "ultra");
});
