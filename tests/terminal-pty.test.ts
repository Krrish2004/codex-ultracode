import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const WRAPPER = `
set -e
stty rows 28 cols 80
saved_tty=$(stty -g)
"$WORKFLOW_PTY_NODE" "$WORKFLOW_PTY_CLI" tui $PANEL_OPTIONS
if [ "$saved_tty" != "$(stty -g)" ]; then
  echo 'The panel did not restore terminal settings' >&2
  exit 1
fi
`;
const F2 = "\x1bOQ";
const F7 = "\x1b[18~";
const F9 = "\x1b[20~";
const F6 = "\x1b[17~";
const LEFT = "\x1b[D";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const PAINT_START = "\x1b[H";
const PAINT_END = "\x1b[J";
const TASK = "pty keyboard probe";

for (const fullscreen of [false, true]) test(`the built ${fullscreen ? "full" : "inline"} TUI handles input and restores the terminal`, { timeout: 30_000 }, async t => {
  const version = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 2_000 });
  if (version.status !== 0 || !version.stdout?.includes("util-linux")) {
    t.skip("util-linux script is unavailable");
    return;
  }

  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-terminal-pty-"));
  const child = spawn("script", ["-qefc", WRAPPER, "/dev/null"], {
    cwd,
    env: {
      ...process.env,
      PANEL_OPTIONS: fullscreen ? "--fullscreen" : "",
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      NO_COLOR: "1",
      CODEX_WORKFLOW_HOME: path.join(cwd, "workflow-home"),
      CODEX_WORKFLOW_FAKE_AGENT: "1",
      WORKFLOW_PTY_NODE: process.execPath,
      WORKFLOW_PTY_CLI: CLI,
    },
    timeout: 25_000,
  });
  let output = "";
  let diagnostics = "";
  let exited = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics += chunk; });
  child.on("error", error => { diagnostics += `${error.message}\n`; });
  child.stdin.on("error", error => { diagnostics += `${error.message}\n`; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  t.after(async () => {
    if (!exited) child.kill();
    await closed;
    await rm(cwd, { recursive: true, force: true });
  });

  const log = () => `${diagnostics}\n${stripVTControlCharacters(output).slice(-4_000)}`;
  async function expectFrame(description: string, expected: (frame: string) => boolean, keys?: string) {
    const start = keys === undefined ? 0 : output.length;
    if (keys !== undefined) child.stdin.write(keys);
    // Each assertion needs a complete redraw emitted after the corresponding input.
    const deadline = Date.now() + 8_000;
    while (!exited && Date.now() < deadline) {
      const frames = output.slice(start).split(PAINT_START).slice(1);
      for (const frame of frames) {
        const end = frame.indexOf(PAINT_END);
        if (end !== -1 && expected(stripVTControlCharacters(frame.slice(0, end)))) return;
      }
      await delay(20);
    }
    assert.fail(`${exited ? "Panel exited" : "Timed out"} waiting for ${description}\n${log()}`);
  }

  const modeOff = (frame: string) => /\bultracode\s+off\b/i.test(frame);
  const modeOn = (frame: string) => /\bultracode\s+on\b/i.test(frame);
  if (!fullscreen) {
    const waitText = async (text: string, keys = "") => {
      const start = keys ? output.length : 0;
      if (keys) child.stdin.write(keys);
      for (let i = 0; i < 150; i++) {
        if (stripVTControlCharacters(output.slice(start)).includes(text)) return;
        await delay(20);
      }
      assert.fail(log());
    };
    await waitText("No workflows yet");
    assert.ok(!output.includes("\x1b[?1049h") && !output.includes("\x1b[H"));
    assert.ok(output.split("\n").length <= 12);
    await waitText("Direct", "\r");
    await waitText("aX▏b", "ab" + LEFT + "X");
    await waitText("Alt+W to ignore", "\x05 ultracode");
    await waitText("Alt+W to restore", "\x1bw");
    await waitText("No workflows yet", "\x1b");
    child.stdin.write("z");
  }
  await expectFrame("initial Ultracode state", modeOff);
  await expectFrame("project model settings", frame => frame.includes("All agents") && frame.includes("New runs only"), "m");
  await expectFrame("save project defaults", frame => frame.includes("Saved Codex settings"), DOWN + RIGHT + DOWN + RIGHT + "\r");
  await expectFrame("F7 to enable Ultracode", modeOn, F7);
  await expectFrame("the saved plan size", frame => /Plan size · medium/.test(frame), "n");
  await expectFrame("load saved settings from the question", frame => /gpt-6.2-sol/.test(frame) && /Effort +low/.test(frame), "m" + F2);
  await expectFrame("choose a specific agent", frame => frame.includes("Agent 1"), RIGHT);
  await expectFrame("cancel without losing the question", frame => frame.includes("m▏"), "\x1b");
  await expectFrame("F9 to cycle the plan size", frame => /Plan size · large/.test(frame), F9);
  await expectFrame("return to history", frame => /Recent runs/.test(frame), "\x1b");
  await expectFrame("the editor to retain the new size", frame => /Plan size · large/.test(frame), "n");
  await expectFrame("leave the editor", frame => /Recent runs/.test(frame), "\x1b");
  await expectFrame("F7 to disable Ultracode", modeOff, F7);

  await expectFrame("ask confirmation", frame => frame.includes(TASK) && /\by\s*\/\s*n\b/i.test(frame), `n${TASK}\r`);
  const tree = (frame: string) => frame.includes("1/1") &&
    frame.split("\n").some(line => line.includes(TASK) && /\bcompleted\b/i.test(line));
  await expectFrame("the fake ask to finish", tree, "y");
  await expectFrame("phase and agent columns", frame => frame.includes("↑↓ Phases") && frame.includes("agent"));
  await expectFrame("enter the phase’s agent list", frame => frame.includes("↑↓ Agents") && !frame.includes("Prompt"), "\r");
  await expectFrame("customize the selected agent", frame => /Apply to +Agent 1/.test(frame), "m");
  await expectFrame("cancel agent settings", tree, "\x1b");
  await expectFrame("open agent", frame => frame.includes("Prompt"), "\r");
  await expectFrame("expand agent", frame => frame.includes("Collapse"), "\r");
  await expectFrame("back to agents", frame => tree(frame) && frame.includes("↑↓ Agents"), LEFT);
  await expectFrame("back to phases", frame => tree(frame) && frame.includes("↑↓ Phases"), "\x1b");
  await expectFrame("save to the project", frame => frame.includes("Project scope") && frame.includes("Tab Scope"), "s");
  await expectFrame("switch save scope with Tab", frame => frame.includes("User scope"), "\t");
  await expectFrame("cancel saving", tree, "\x1b");
  await expectFrame("the ask result", frame => frame.includes("fake:") &&
    frame.includes(`"task": "${TASK}"`), "o");
  await expectFrame("Left to return to the run tree", tree, LEFT);
  await expectFrame("Left to return to run history", frame => new RegExp(`›[^\n]*${TASK}`).test(frame), LEFT);
  await expectFrame("Enter to reopen the selected run", tree, "\r");

  await expectFrame("mouse opens agent", frame => frame.includes("Prompt"), "\x1b[<0;35;4M\x1b[<0;35;4m");
  await expectFrame("mouse expands prompt", frame => frame.includes("Collapse"), "\x1b[<0;39;6M");
  await expectFrame("right click goes back", tree, "\x1b[<2;20;4M");
  if (!fullscreen) {
    child.stdin.write("z");
    for (let i = 0; i < 100 && !output.includes("\x1b[?1049l"); i++) await delay(20);
    assert.ok(output.includes("\x1b[?1049l"));
  }
  child.stdin.write(F6);
  assert.deepEqual(await closed, { code: 0, signal: null }, log());
  for (const [enable, restore] of [
    ["\x1b[?1000h", "\x1b[?1000l"],
    ["\x1b[?1006h", "\x1b[?1006l"],
    ["\x1b[?1049h", "\x1b[?1049l"], // Alternate screen
    ["\x1b[?25l", "\x1b[?25h"],     // Cursor visibility
    ["\x1b[?2004h", "\x1b[?2004l"], // Bracketed paste
  ] as const) {
    const entered = output.indexOf(enable);
    assert.ok(entered !== -1, `Missing terminal setup ${JSON.stringify(enable)}`);
    assert.ok(output.lastIndexOf(restore) > entered, `Missing terminal cleanup ${JSON.stringify(restore)}`);
  }
});

test("tui --lane opens the launcher's own completed workflow without thread metadata", { timeout: 40_000 }, async t => {
  const version = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 2_000 });
  if (!version.stdout?.includes("util-linux")) return t.skip("util-linux script is unavailable");
  const cwd = await mkdtemp(path.join(tmpdir(), "workflow-lane-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env, CODEX_WORKFLOW_HOME: cwd, CODEX_WORKFLOW_FAKE_AGENT: "1", CODEX_THREAD_ID: "",
    SHELL: "/bin/sh", TERM: "xterm-256color", NO_COLOR: "1", PANEL_OPTIONS: "--lane --fullscreen",
    WORKFLOW_PTY_NODE: process.execPath, WORKFLOW_PTY_CLI: CLI, CODEX_ULTRA_RUNTIME: "",
  };
  for (const chat of ["first-chat", "second-chat"]) {
    env.CODEX_ULTRA_RUNTIME = path.join(cwd, chat);
    const run = spawnSync(process.execPath, [CLI, "ask", "--json", "--mode", "direct", "--", chat],
      { cwd, env, timeout: 12_000, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  }
  env.CODEX_ULTRA_RUNTIME = path.join(cwd, "first-chat");
  const child = spawn("script", ["-qefc", WRAPPER, "/dev/null"], { cwd, env, timeout: 10_000 });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    if (output.includes(PAINT_END) && child.stdin.writable) child.stdin.end("q");
  });
  const status = await new Promise<number | null>(resolve => child.once("close", resolve));
  const frame = stripVTControlCharacters(output);
  assert.equal(status, 0, frame);
  assert.match(frame, /first-chat/);
  assert.match(frame, /↑↓ Phases/);
  assert.doesNotMatch(frame, /second-chat/);
});
