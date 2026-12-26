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
    assert.deepEqual(argv.splice(idx, 4), ["-c", 'model="gpt-6.2-sol"', "-c", 'model_reasoning_effort="high"']);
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

test("isolated Codex session passes literal args, opens F6 overlay, and toggles per project", {
  skip: !ptyAvailable, timeout: 20_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "workflow-launch-"));
  const project = path.join(dir, "sample repo's #1");
  await mkdir(project);
  const writeTool = async (name: string, body: string) =>
    writeFile(path.join(dir, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
  await writeTool("codex", `
    printf '%s\\0' "$PWD" "$CODEX_ULTRA_SESSION" "$@" > "$TEST_DIR/argv"
    printf '%s' "$TMUX" > "$TEST_DIR/tmux"
    echo "CODEX-STUB"
    read -r line
    exit 13
  `);
  await writeTool("codex-workflow", `
    case "$1" in
      tui) printf '%s' "$PWD" > "$TEST_DIR/overlay"; echo 'FAKE OVERLAY'; read -r line ;;
      ultracode)
        case "$2" in
          status) if [[ -f "$TEST_DIR/on" ]]; then echo ON; else echo OFF; fi ;;
          toggle) printf '%s' "$PWD" > "$TEST_DIR/on" ;;
        esac ;;
    esac
  `);
  const child = spawn("script", ["-qefc",
    'stty rows 26 cols 100; exec "$LAUNCHER" -C "$PROJECT" "$PROMPT" ";"', "/dev/null"], {
    cwd: dir,
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_DIR: dir, CODEX_HOME: dir, LAUNCHER: launcher, PROJECT: project,
      PROMPT: "a 'literal' $(touch injected) prompt", TERM: "xterm-256color", SHELL: "/bin/bash",
    },
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  async function waitFor(text: string): Promise<void> {
    for (let i = 0; i < 150; i++) {
      if (output.includes(text)) return;
      if (child.exitCode !== null) break;
      await delay(30);
    }
    assert.fail(`Missing ${text}: ${JSON.stringify(output.slice(-500))}`);
  }
  try {
    await waitFor("CODEX-STUB");
    await waitFor("OFF");
    const argv = (await readFile(path.join(dir, "argv"), "utf8")).split("\0");
    assert.deepEqual(argv.slice(0, 2), [dir, "1"]);
    assert.deepEqual(argv.slice(-5), ["-C", project, "a 'literal' $(touch injected) prompt", ";", ""]);
    await assert.rejects(readFile(path.join(dir, "injected")), { code: "ENOENT" });
    const socket = (await readFile(path.join(dir, "tmux"), "utf8")).split(",")[0]!;
    assert.ok(socket.startsWith("/"));
    child.stdin.write("\x1b[17~");
    await waitFor("FAKE OVERLAY");
    assert.equal(await readFile(path.join(dir, "overlay"), "utf8"), project);
    output = "";
    child.stdin.write("\r");
    await waitFor("CODEX-STUB");
    output = "";
    child.stdin.write("\x1b[18~");
    await waitFor("ON");
    assert.equal(await readFile(path.join(dir, "on"), "utf8"), project);
    child.stdin.end("quit\r");
    assert.equal((await closed)[0], 13);
    await assert.rejects(readFile(socket), { code: "ENOENT" });
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});
