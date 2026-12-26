import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/codex-ultra", import.meta.url));
const ptyAvailable = process.platform === "linux" && spawnSync("tmux", ["-V"]).status === 0 &&
  spawnSync("script", ["--version"]).status === 0;

test("the launcher handles exact /ultracode, /workflows, /effort, and /config composer commands", {
  skip: !ptyAvailable, timeout: 15_000,
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "workflow-slash-"));
  await writeFile(path.join(dir, "codex"), `#!/bin/bash
set -eu
printf '%s' "$TMUX" > "$CODEX_HOME/tmux"
printf 'CODEX-COMPOSER\\n'
while IFS= read -erp '› ' line; do
  if [[ $line == quit-test ]]; then exit 0; fi
  printf '%s\\0' "$line" >> "$CODEX_HOME/prompts"
  printf 'PROMPT-RECORDED\\n'
done
`, { mode: 0o700 });
  await writeFile(path.join(dir, "codex-workflow"), `#!/bin/sh
case "$1" in
  tui) echo WORKFLOWS-DOCK; bash -c 'read -rsn 1 key' ;;
  effort|config) echo "SETTINGS-$1"; read -r line ;;
  *) echo OFF ;;
esac
`, { mode: 0o700 });
  const child = spawn("script", ["-qefc",
    'stty rows 26 cols 100; exec "$LAUNCHER"', "/dev/null"], {
    cwd: dir,
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, CODEX_HOME: dir, LAUNCHER: launcher,
      INPUTRC: "/dev/null", TERM: "xterm-256color", SHELL: "/bin/bash",
    },
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });
  async function waitFor(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 150; i++) {
      if (predicate()) return;
      if (child.exitCode !== null) break;
      await delay(30);
    }
    assert.fail(`Composer did not respond: ${JSON.stringify(output.slice(-500))}`);
  }
  try {
    await waitFor(() => output.includes("CODEX-COMPOSER") && output.includes("› "));
    const socket = (await readFile(path.join(dir, "tmux"), "utf8")).split(",")[0]!;
    const tmux = (...args: string[]) => spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8" }).stdout.trimEnd();
    const main = tmux("display-message", "-p", "#{pane_id}");
    function composerEndsWith(text: string): boolean {
      return tmux("capture-pane", "-pt", main).endsWith(text ? `› ${text}` : "›");
    }
    const argumentsText = "'a literal argument'  $(touch injected); path/to/file $HOME";
    const cases = [
      { keys: " ", expected: `$ultracode ${argumentsText}`, accept: argumentsText },
      { keys: "/ultracodex keep", expected: "/ultracodex keep" },
      { keys: "/help", expected: "/help" },
      { keys: "/workflows with arguments", expected: "/workflows with arguments" },
      { keys: "/workflows-extra", expected: "/workflows-extra" },
      { keys: "/effort high", expected: "/effort high" },
      { keys: "/effort-extra", expected: "/effort-extra" },
      { keys: "/config list", expected: "/config list" },
      { keys: "/configuration", expected: "/configuration" },
      { keys: "/Config", expected: "/Config" },
      { keys: "mention /ultracode here", expected: "mention /ultracode here" },
      { keys: "/ultracode/file keep", expected: "/ultracode/file keep" },
      { keys: "\r", expected: "$ultracode after Enter", accept: "after Enter" },
      { keys: "\t", expected: "$ultracode after Tab", accept: "after Tab" },
      { keys: `/ultracode ${argumentsText}`, expected: `$ultracode ${argumentsText}` },
    ] as const;
    for (const [index, input] of cases.entries()) {
      if ("accept" in input) {
        child.stdin.write("/ultracode");
        await waitFor(() => composerEndsWith("/ultracode"));
        child.stdin.write(input.keys);
        await waitFor(() => composerEndsWith("$ultracode"));
        assert.equal(output.split("PROMPT-RECORDED").length, index + 1);
        child.stdin.write(`${input.accept}\r`);
      } else {
        child.stdin.write(input.keys);
        await waitFor(() => composerEndsWith(input.keys));
        child.stdin.write("\r");
      }
      await waitFor(() => output.split("PROMPT-RECORDED").length === index + 2);
      const prompts = (await readFile(path.join(dir, "prompts"), "utf8")).split("\0");
      assert.equal(prompts[index], input.expected, `Submitted prompt for ${JSON.stringify(input.keys)}`);
    }
    await assert.rejects(readFile(path.join(dir, "injected")), { code: "ENOENT" });
    const currentPane = () => tmux("display-message", "-p", "#{pane_id}");
    for (const command of ["effort", "config"]) {
      child.stdin.write(`/${command}`);
      await waitFor(() => composerEndsWith(`/${command}`));
      child.stdin.write("\r");
      await waitFor(() => output.includes(`SETTINGS-${command}`) && composerEndsWith(""));
      assert.equal(currentPane(), main);
      output = "";
      child.stdin.write("\r");
      await waitFor(() => output.includes("› "));
    }
    child.stdin.write("/workflows");
    await waitFor(() => composerEndsWith("/workflows"));
    child.stdin.write("\r");
    await waitFor(() => output.includes("WORKFLOWS-DOCK") && composerEndsWith(""));
    const dock = currentPane();
    assert.notEqual(dock, main);
    child.stdin.write("\x1b[<0;3;2M\x1b[<0;3;2m"); // Click the Codex pane.
    await waitFor(() => currentPane() === main);
    child.stdin.write("/workflows");
    await waitFor(() => composerEndsWith("/workflows"));
    child.stdin.write("\r");
    await waitFor(() => currentPane() === dock && composerEndsWith(""));
    assert.deepEqual((await readFile(path.join(dir, "prompts"), "utf8")).split("\0"), [
      ...cases.map(input => input.expected), "",
    ]);
    child.stdin.write("\x1b"); // Escape closes the dock from its history screen.
    await waitFor(() => currentPane() === main);
    child.stdin.end("quit-test\r");
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});
