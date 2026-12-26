import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function runSelfTest(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", cli, "self-test", ...args], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, CODEX_WORKFLOW_FAKE_AGENT: "1" },
  });
}

test("self-test requires an explicit live opt-in", () => {
  const result = runSelfTest("--json");
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /self-test --live/);
});

test("live self-test rejects caller workspaces, configs, and prompts", () => {
  for (const args of [["--cwd", "."], ["--config", "custom.mjs"], ["--args", "{}"], ["--", "user prompt"]]) {
    const result = runSelfTest("--live", ...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /self-test --live/);
  }
});

test("live self-test does not silently use the fake runner", () => {
  const result = runSelfTest("--live");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /CODEX_WORKFLOW_FAKE_AGENT/);
});
