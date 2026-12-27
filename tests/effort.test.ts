import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readAgentSettings, writeAgentSettings } from "../src/agent-settings.js";
import { EffortPanel } from "../src/cli/effort.js";
import { ProjectMode } from "../src/cli/ultracode.js";

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-effort-"));
  const home = process.env.CODEX_WORKFLOW_HOME;
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  const picker = process.env.CODEX_ULTRA_PICKER;
  delete process.env.CODEX_ULTRA_PICKER;
  process.env.CODEX_WORKFLOW_HOME = cwd;
  delete process.env.CODEX_ULTRA_RUNTIME;
  t.after(async () => {
    if (picker === undefined) delete process.env.CODEX_ULTRA_PICKER;
    else process.env.CODEX_ULTRA_PICKER = picker;
    if (home === undefined) delete process.env.CODEX_WORKFLOW_HOME;
    else process.env.CODEX_WORKFLOW_HOME = home;
    if (runtime === undefined) delete process.env.CODEX_ULTRA_RUNTIME;
    else process.env.CODEX_ULTRA_RUNTIME = runtime;
    await rm(cwd, { recursive: true, force: true });
  });
  return cwd;
}

test("slider and Tab are independent, save preserves model and individual overrides", async t => {
  const cwd = await fixture(t);
  const agents = { "phase:Read": { model: "gpt-6.3-astra" } };
  await writeAgentSettings(cwd, { all: { model: "gpt-6.2-sol", effort: "medium" }, agents });
  const panel = await EffortPanel.open(cwd, "effort");
  panel.key("tab");
  panel.key("right");
  const lines = panel.render(110, 12, false);
  assert.match(lines.join("\n"), /dynamic workflows on every task/);
  const labels = lines.findIndex(row => row.includes("medium"));
  assert.equal(lines[labels - 1]!.indexOf("▲"), lines[labels]!.indexOf("high") + 2);
  assert.equal(await new ProjectMode(cwd, cwd).read(), false);
  assert.equal(panel.key("s"), undefined);
  assert.match(panel.render(110, 12, false).join("\n"), /codex-ultra/);
  await panel.save(false);
  assert.equal(await new ProjectMode(cwd, cwd).read(), true);
  assert.deepEqual(await readAgentSettings(cwd), { all: { model: "gpt-6.2-sol", effort: "high" }, agents });
});

test("mouse edits survive only in the selected launcher session", async t => {
  const cwd = await fixture(t);
  await writeFile(path.join(cwd, "project"), cwd);
  process.env.CODEX_ULTRA_RUNTIME = cwd;
  const panel = await EffortPanel.open(cwd, "effort");
  const lines = panel.render(80, 10, false);
  for (const label of ["low", "Ultracode"]) {
    const row = lines.findIndex(line => line.includes(label));
    panel.mouse({ kind: "click", x: lines[row]!.indexOf(label) + 1, y: row + 1 });
  }
  assert.equal(panel.key("s"), "session");
  await panel.save(true);
  assert.equal((await readAgentSettings(cwd)).all?.effort, "low");
  assert.equal(await new ProjectMode(cwd, cwd).read(), true);
  delete process.env.CODEX_ULTRA_RUNTIME;
  assert.equal(await new ProjectMode(cwd, cwd).read(), false);
  assert.deepEqual(await readAgentSettings(cwd), {});
});

test("config edits are staged, cancel leaves all defaults intact", async t => {
  const cwd = await fixture(t);
  const mode = new ProjectMode(cwd, cwd);
  const panel = await EffortPanel.open(cwd, "config");
  for (const key of ["right", "down", "space", "down", "right"]) panel.key(key);
  assert.match(panel.render(100, 10, false).join("\n"), /large .*<50 agents/);
  assert.equal(panel.key("escape"), "cancel");
  assert.deepEqual(await mode.settings(), { enabled: false, keyword: true, size: "medium", session: false });
  const next = await EffortPanel.open(cwd, "config");
  for (const key of ["right", "down", "space", "down", "right"]) next.key(key);
  assert.equal(next.key("return"), "save");
  await next.save(false);
  assert.deepEqual(await mode.settings(), { enabled: true, keyword: false, size: "large", session: false });
});

test("Tab alone preserves inherited effort, including after a narrow redraw", async t => {
  const cwd = await fixture(t);
  const panel = await EffortPanel.open(cwd, "effort");
  panel.key("tab");
  for (const [width, height] of [[32, 8], [48, 9], [64, 10], [120, 12]] as const) {
    const lines = panel.render(width, height, false);
    assert.ok(lines.length <= height && lines.every(line => line.length < width));
    assert.match(lines.join("\n"), /Ultracode +on/);
    assert.match(lines.at(-1)!, /esc cancel|esc to cancel/);
  }
  await panel.save(false);
  assert.deepEqual(await readAgentSettings(cwd), {});
  assert.equal(await new ProjectMode(cwd, cwd).read(), true);
});

test("unset effort starts at medium and selecting it explicitly persists medium", async t => {
  const cwd = await fixture(t);
  const panel = await EffortPanel.open(cwd, "effort");
  const lines = panel.render(80, 10, false);
  const y = lines.findIndex(row => row.includes("medium"));
  const medium = lines[y]!.indexOf("medium");
  assert.equal(lines[y - 1]!.indexOf("▲"), medium + 3);
  panel.mouse({ kind: "click", x: medium + 1, y: y + 1 });
  await panel.save(false);
  assert.equal((await readAgentSettings(cwd)).all?.effort, "medium");
});

test("saving from a session keeps newer agent overrides from the project", async t => {
  const cwd = await fixture(t);
  await writeFile(path.join(cwd, "project"), cwd);
  process.env.CODEX_ULTRA_RUNTIME = cwd;
  await writeAgentSettings(cwd, { all: { effort: "medium" } }, true);
  const panel = await EffortPanel.open(cwd, "effort");
  delete process.env.CODEX_ULTRA_RUNTIME;
  const agents = { "label:Check": { model: "gpt-6.3-astra" } };
  await writeAgentSettings(cwd, { agents });
  process.env.CODEX_ULTRA_RUNTIME = cwd;
  panel.key("left");
  await panel.save(false);
  assert.deepEqual(await readAgentSettings(cwd), { all: { effort: "low" }, agents });
});

async function nativeFixture(t: TestContext) {
  const cwd = await fixture(t);
  const reply = path.join(cwd, "picker-test");
  await writeFile(reply, "", { mode: 0o600 });
  await writeFile(path.join(cwd, "project"), cwd);
  process.env.CODEX_ULTRA_RUNTIME = cwd;
  const levels = ["Low", "Medium", "High", "Extra high", "Persistent", "Max", "Ultra"].map(label =>
    ({ id: label === "Extra high" ? "xhigh" : label.toLowerCase(), label }));
  const picker = { model: "GPT-6.3 Astra", current: "xhigh", levels, reply };
  process.env.CODEX_ULTRA_PICKER = JSON.stringify(picker);
  return { cwd, picker, reply };
}

test("native effort uses the current model and preserves workflow overrides", async t => {
  const { cwd, reply, picker } = await nativeFixture(t);
  const settings = { all: { effort: "low" } } as const;
  await writeAgentSettings(cwd, settings);
  const panel = await EffortPanel.open(cwd, "effort");
  const lines = panel.render(80, 12, false);
  assert.match(lines.join("\n"), /GPT-6\.3 Astra/);
  const row = lines.findIndex(line => line.includes("Extra high"));
  assert.deepEqual(lines[row]!.trim().split(/  +/).slice(0, 7), picker.levels.map(l => l.label));
  assert.equal(lines[row - 1]!.indexOf("▲"), lines[row]!.indexOf("Extra high") + 5);
  panel.key("right");
  panel.key("tab");
  assert.equal(panel.key("s"), "session");
  await panel.save(true);
  assert.equal(await readFile(reply, "utf8"), "session:4");
  assert.deepEqual(await readAgentSettings(cwd), settings);
  assert.equal(await new ProjectMode(cwd, cwd).read(), true);
});

test("native Max and Ultra require confirmation, clicks use the original indexes", async t => {
  const { cwd, reply } = await nativeFixture(t);
  const panel = await EffortPanel.open(cwd, "effort");
  for (const label of ["Max", "Ultra"]) {
    const lines = panel.render(100, 12, false);
    const row = lines.findIndex(line => line.includes("Persistent"));
    panel.mouse({ kind: "click", x: lines[row]!.indexOf(label) + 1, y: row + 1 });
    assert.equal(panel.key("return"), undefined);
    assert.match(panel.render(100, 12, false).join("\n"), /confirm/i);
    assert.equal(await readFile(reply, "utf8"), "");
  }
  assert.equal(panel.key("return"), "save");
  await panel.save(false);
  assert.equal(await readFile(reply, "utf8"), "default:6");
  assert.deepEqual(await readAgentSettings(cwd), {});
});

test("native Tab-only save skips reply and accepts a single supported level", async t => {
  const { cwd, reply, picker } = await nativeFixture(t);
  process.env.CODEX_ULTRA_PICKER = JSON.stringify({ ...picker, levels: [picker.levels[3]] });
  const panel = await EffortPanel.open(cwd, "effort");
  assert.match(panel.render(80, 12, false).join("\n"), /Extra high/);
  panel.key("tab");
  await panel.save(false);
  assert.equal(await readFile(reply, "utf8"), "");
  assert.equal(await new ProjectMode(cwd, cwd).read(), true);
});

test("native picker rejects malformed levels, unsafe paths and replaced reply files", async t => {
  const { cwd, reply, picker } = await nativeFixture(t);
  const panel = await EffortPanel.open(cwd, "effort");
  panel.key("left");
  await rm(reply);
  await symlink(path.join(cwd, "project"), reply);
  await assert.rejects(panel.save(false));
  assert.equal(await readFile(path.join(cwd, "project"), "utf8"), cwd);
  for (const patch of [{ current: "unknown" }, { levels: [] }, { model: "x\x1b[0m" }, { reply: path.join(cwd, "project") },
    { reply: path.join(cwd, "picker-missing") }, { reply: path.resolve(cwd, "..", "picker-test") }, { reply }]) {
    process.env.CODEX_ULTRA_PICKER = JSON.stringify({ ...picker, ...patch });
    await assert.rejects(EffortPanel.open(cwd, "effort"));
  }
});

test("narrow native labels are clickable from their very first cell", async t => {
  const { cwd, reply, picker } = await nativeFixture(t);
  process.env.CODEX_ULTRA_PICKER = JSON.stringify({ ...picker, current: "persistent" });
  const panel = await EffortPanel.open(cwd, "effort");
  const rows = panel.render(32, 10, false);
  const y = rows.findIndex(row => row.includes("Persistent"));
  panel.mouse({ kind: "click", x: rows[y]!.indexOf("Persistent") + 1, y: y + 1 });
  assert.equal(panel.key("return"), "save");
  await panel.save(false);
  assert.equal(await readFile(reply, "utf8"), "default:4");
});

test("native picker refuses an empty but different reply file", async t => {
  const { cwd, reply } = await nativeFixture(t);
  const panel = await EffortPanel.open(cwd, "effort");
  panel.key("left");
  await rename(reply, reply + ".old");
  await writeFile(reply, "");
  await assert.rejects(panel.save(false));
  assert.equal(await readFile(reply, "utf8"), "");
});
