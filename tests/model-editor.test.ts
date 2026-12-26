import assert from "node:assert/strict";
import test from "node:test";
import width from "string-width";
import { EFFORTS, MODELS } from "../src/agent-settings.js";
import { changeModelEditor, modelEditor } from "../src/cli/model-editor.js";
import { compactFrame, frame, newView } from "../src/cli/terminal-view.js";

test("a draft keeps project defaults separate from per-agent overrides and supports resetting one scope", () => {
  const old = { agents: { "phase:Plan": { model: "gpt-6.2-sol" } } };
  let draft = modelEditor(old, 6);
  const keys = (...names: string[]) => {
    for (const name of names) draft = changeModelEditor(draft, name);
  };
  keys("down", "right", "down", "left");
  assert.deepEqual(draft.settings.all, { model: MODELS[0], effort: "ultra" });
  keys("up", "up", "right", "down", "down", "right");
  assert.deepEqual(draft.settings.agents?.["1"], { effort: EFFORTS[0] });
  assert.deepEqual(old, { agents: { "phase:Plan": { model: "gpt-6.2-sol" } } });
  keys("r");
  assert.deepEqual(draft.settings.agents, old.agents);
  assert.equal(draft.settings.all?.model, MODELS[0]);
});

test("the editor opens on a phase or invocation and offers the selected agent label", () => {
  const phase = { label: "Plan", agents: [] };
  const agent = { index: 7, phase: "Plan", label: "Identify questions", key: "a", state: "completed" as const };
  assert.equal(modelEditor({}, 6, phase).target, "phase:Plan");
  const draft = modelEditor({}, 6, { ...phase, agent });
  assert.equal(draft.target, "7");
  assert.ok(draft.targets.includes("label:Identify questions"));
  assert.ok(draft.targets.includes("phase:Plan"));
});

test("model and effort controls fit both panel sizes and preserve the question", () => {
  const view = newView();
  view.page = "compose";
  view.input = "Draft question";
  view.models = modelEditor({}, 6);
  for (const render of [frame, compactFrame]) {
    for (const [columns, height] of [[24, 5], [48, 7], [80, 12]] as const) {
      const content = render(view, columns, height, false);
      assert.ok(content.split("\r\n").length <= height);
      assert.ok(content.split("\r\n").every(row => width(row) <= columns));
      assert.match(content, /All agents/);
      assert.match(content, /Model/);
      assert.match(content, /Effort/);
      assert.match(content, /new runs/i);
    }
  }
  delete view.models;
  assert.match(frame(view, 80, 14, false), /Draft question▏/);
});
