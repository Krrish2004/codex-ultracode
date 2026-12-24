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

test("the launcher expands the exact /ultracode composer command", {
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
  await writeFile(path.join(dir, "codex-workflow"), "#!/bin/sh\necho OFF\n", { mode: 0o700 });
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
    function composerEndsWith(text: string): boolean {
      const captured = spawnSync("tmux", ["-S", socket, "capture-pane", "-p"], { encoding: "utf8" });
      return captured.stdout?.trimEnd().endsWith(`› ${text}`) === true;
    }
    const argumentsText = "'a literal argument'  $(touch injected); path/to/file $HOME";
    const cases = [
      { keys: " ", expected: `$ultracode ${argumentsText}`, accept: argumentsText },
      { keys: "/ultracodex keep", expected: "/ultracodex keep" },
      { keys: "/help", expected: "/help" },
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
    child.stdin.end("quit-test\r");
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});
