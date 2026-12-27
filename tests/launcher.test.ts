import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/codex-ultra", import.meta.url));
const ptyAvailable = process.platform === "linux" && spawnSync("tmux", ["-V"]).status === 0 &&
  spawnSync("script", ["--version"]).status === 0;

test("launcher requires an interactive terminal", { skip: !ptyAvailable }, () => {
  const result = spawnSync(launcher, [], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /terminal/i);
});

test("the launcher preserves developer instructions from the active config and CLI", {
  skip: !ptyAvailable, timeout: 15_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "workflow-instructions-"));
  const config = path.join(dir, "config.toml");
  const run = async (args: string, installed = false): Promise<string[]> => {
    const result = spawnSync("script", ["-qefc", `stty rows 26 cols 100; exec "$LAUNCHER" ${args}`, "/dev/null"], {
      cwd: dir, encoding: "utf8", timeout: 4000,
      env: {
        ...process.env, PATH: `${dir}:${process.env.PATH}`, CODEX_HOME: dir, LAUNCHER: launcher,
        TERM: "xterm-256color", SHELL: "/bin/bash",
      },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const argv = (await readFile(path.join(dir, "arguments"), "utf8")).split("\n").filter(Boolean);
    assert.equal(argv.shift(), "-c");
    assert.match(argv.shift()!, /^shell_environment_policy.set.CODEX_ULTRA_RUNTIME="\/tmp\/codex-ultra\.[a-zA-Z0-9]+"$/);
    if (installed) return argv;
    const idx = argv.indexOf('model="gpt-6.2-sol"') - 1;
    assert.ok(idx >= 0);
    assert.deepEqual(argv.splice(idx, 4), ["-c", 'model="gpt-6.2-sol"', "-c", 'model_reasoning_effort="medium"']);
    return argv;
  };
  try {
    await writeFile(path.join(dir, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CODEX_HOME/arguments"\n', { mode: 0o700 });
    await writeFile(path.join(dir, "codex-workflow"), "#!/bin/sh\necho OFF\n", { mode: 0o700 });
    await writeFile(config, 'developer_instructions = "keep this"\n');
    assert.deepEqual(await run("resume --last"), ["resume", "--last"]);
    await writeFile(config, '# developer_instructions = "comment only"\n');
    assert.deepEqual(await run("-c developer_instructions=custom"), ["-c", "developer_instructions=custom"]);
    await writeFile(path.join(dir, "work.config.toml"), 'developer_instructions = "custom profile"\n');
    assert.deepEqual(await run("--profile=work"), ["--profile=work"]);
    assert.deepEqual(await run("-p work"), ["-p", "work"]);
    assert.deepEqual(await run("-C . --effort ultracode -- --ultracode").then(args => args.slice(-4)), ["-C", ".", "--", "--ultracode"]);
    const literal = await run("'Explain developer_instructions=custom'");
    assert.equal(literal[0], "-c");
    assert.equal(literal[2], "Explain developer_instructions=custom");
    const next = await run("");
    assert.equal(next.length, 2);
    assert.equal(next[0], "-c");
    assert.match(next[1]!, /^developer_instructions='.*codex-workflow ultracode status --short.*'$/);
    await writeFile(path.join(dir, "codex-ultra.config.toml"), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n');
    const installed = await run("", true);
    assert.deepEqual(installed.slice(-2), ["--profile", "codex-ultra"]);
    assert.match(installed[1]!, /developer_instructions/);
    assert.ok(!installed.some(arg => arg.startsWith("model=")));
    assert.equal(await readFile(config, "utf8"), '# developer_instructions = "comment only"\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isolated Codex session preserves literal args and opens effort and workflows in the launch project", {
  skip: !ptyAvailable, timeout: 20_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "workflow-launch-"));
  const project = path.join(dir, "sample repo's #1");
  const functionKeys = "\x1bOR\x1bOS\x1b[15~\x1b[17~\x1b[18~\x1b[21~";
  await mkdir(project);
  const writeTool = async (name: string, body: string) =>
    writeFile(path.join(dir, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
  await writeTool("codex", `
    printf '%s\\0' "$PWD" "$CODEX_ULTRA_SESSION" "$@" > "$TEST_DIR/argv"
    printf '%s' "$TMUX" > "$TEST_DIR/tmux"
    echo "WAITING-FOR-KEYS"
    IFS= read -rsN ${functionKeys.length} keys
    printf '%s' "$keys" > "$TEST_DIR/keys"
    echo "CODEX-STUB"
    while IFS= read -erp '› ' line; do
      if [[ $line == quit ]]; then exit 13; fi
    done
  `);
  await writeTool("codex-workflow", `
    case "$1" in
      effort)
        printf '%s\\0' "$PWD" "$(stty size)" > "$TEST_DIR/effort"
        printf '{}' > "$CODEX_ULTRA_RUNTIME/session-agent-settings.json"
        touch "$CODEX_ULTRA_RUNTIME/ignore-keyword" "$CODEX_ULTRA_RUNTIME/keyword-off"
        echo 'FAKE EFFORT'
        read -r line ;;
      tui) printf '%s\\0' "$PWD" "$@" > "$TEST_DIR/dock"; echo 'FAKE DOCK'; read -rsn 1 key ;;
      ultracode) echo OFF ;;
    esac
  `);
  const child = spawn("script", ["-qefc",
    'stty rows 24 cols 100; exec "$LAUNCHER" -C "$PROJECT" "$PROMPT" ";"', "/dev/null"], {
    cwd: dir,
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_DIR: dir, CODEX_HOME: dir, LAUNCHER: launcher, PROJECT: project,
      PROMPT: "a 'literal' $(touch injected) prompt", INPUTRC: "/dev/null", TERM: "xterm-256color", SHELL: "/bin/bash",
    },
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  let socket: string | undefined;
  function tmux(...args: string[]): string {
    const result = spawnSync("tmux", ["-S", socket!, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  const active = () => tmux("display-message", "-p", "#{pane_id} #{window_zoomed_flag}");
  const paneIds = () => tmux("list-panes", "-F", "#{pane_id}").split("\n");
  async function waitUntil(condition: () => boolean, failure: string): Promise<void> {
    for (let i = 0; i < 150; i++) {
      if (condition()) return;
      if (child.exitCode !== null) break;
      await delay(30);
    }
    assert.fail(`${failure}: ${JSON.stringify(output.slice(-500))}`);
  }
  async function waitFor(text: string): Promise<void> {
    await waitUntil(() => output.includes(text), `Missing ${text}`);
  }
  try {
    await waitFor("WAITING-FOR-KEYS");
    child.stdin.write(functionKeys);
    await waitFor("CODEX-STUB");
    assert.equal(await readFile(path.join(dir, "keys"), "utf8"), functionKeys);
    const argv = (await readFile(path.join(dir, "argv"), "utf8")).split("\0");
    assert.deepEqual(argv.slice(0, 2), [dir, "1"]);
    assert.deepEqual(argv.slice(-5), ["-C", project, "a 'literal' $(touch injected) prompt", ";", ""]);
    await assert.rejects(readFile(path.join(dir, "injected")), { code: "ENOENT" });
    socket = (await readFile(path.join(dir, "tmux"), "utf8")).split(",")[0]!;
    assert.ok(socket.startsWith("/"));
    assert.equal(tmux("show-options", "-gv", "status"), "off");
    const [main] = paneIds();
    async function submitAlias(alias: string): Promise<void> {
      child.stdin.write(alias);
      await waitUntil(() => tmux("capture-pane", "-pt", main!).endsWith(`› ${alias}`), `Missing ${alias}`);
      child.stdin.write("\r");
    }
    await submitAlias("/effort");
    await waitFor("FAKE EFFORT");
    assert.deepEqual((await readFile(path.join(dir, "effort"), "utf8")).split("\0"), [project, "12 100", ""]);
    // The popup starts at row 13 of the 24-row terminal with the status bar off.
    assert.match(output, /\x1b\[13;1HFAKE EFFORT/);
    assert.deepEqual(paneIds(), [main]);
    output = "";
    child.stdin.write("\r");
    await waitFor("CODEX-STUB");

    await submitAlias("/workflows");
    await waitFor("FAKE DOCK");
    assert.deepEqual((await readFile(path.join(dir, "dock"), "utf8")).split("\0"), [project, "tui", "--fullscreen", ""]);
    assert.match(tmux("capture-pane", "-pt", main!), /CODEX-STUB/);
    const dock = paneIds().find(id => id !== main)!;
    const [width, height, top] = tmux("display-message", "-pt", dock, "#{pane_width} #{pane_height} #{pane_top}").split(" ").map(Number);
    assert.equal(width, 100);
    assert.ok(height! >= 9 && top! >= 9);
    assert.equal(active(), `${dock} 0`);

    child.stdin.write("\x1b");
    await waitUntil(() => paneIds().length === 1, "Escape did not close the dock");
    assert.equal(active(), `${main} 0`);

    tmux("resize-window", "-y", "10");
    await submitAlias("/workflows");
    await waitUntil(() => active().endsWith(" 1"), "/workflows did not use the short-terminal layout");
    assert.notEqual(active().split(" ")[0], main);
    child.stdin.write("\x1b");
    await waitUntil(() => paneIds().length === 1, "Dock did not close after exiting its TUI");
    assert.equal(active(), `${main} 0`);
    child.stdin.end("quit\r");
    assert.equal((await closed)[0], 13);
    await assert.rejects(readFile(path.join(path.dirname(socket), "session-agent-settings.json")), { code: "ENOENT" });
    await assert.rejects(readFile(path.dirname(socket)), { code: "ENOENT" });
  } finally {
    if (socket) spawnSync("tmux", ["-S", socket, "kill-server"]);
    if (child.exitCode === null) child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});
