import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../bin/configure.mjs", import.meta.url));
const provider = 'status_line_provider = { server = "codex-workflow", tool = "workflow_footer" }';

function fixture(t: TestContext, original?: string, useDefaultHome = false) {
  const home = mkdtempSync(join(tmpdir(), "workflow-configure-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configHome = join(home, useDefaultHome ? ".codex" : "custom-codex");
  mkdirSync(configHome);
  const config = join(configHome, "config.toml");
  if (original !== undefined) writeFileSync(config, original);
  const run = (action: "install" | "uninstall" | "check", status = 0) => {
    const result = spawnSync(process.execPath, [script, action], {
      env: { ...process.env, HOME: home, CODEX_HOME: useDefaultHome ? "" : configHome },
      encoding: "utf8",
    });
    assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
    return result;
  };
  return { home, configHome, config, run, read: () => readFileSync(config, "utf8") };
}

test("installs and reverses the workflow configuration beside existing settings", (t) => {
  const original = [
    'model = "gpt-test"',
    '',
    '[mcp_servers.docs]',
    'url = "https://example.test/mcp"',
    '',
    '["tui"] # retained header',
    'status_line = ["model", "project-root"]',
    '',
  ].join("\r\n");
  const { home, configHome, run, read } = fixture(t, original);
  run("check", 1);
  run("install");
  const installed = read();
  assert.ok(installed.includes(`${provider} # Managed by codex-workflow configure\r\n`));
  assert.ok(installed.includes('[mcp_servers.codex-workflow]'));
  assert.ok(installed.includes(JSON.stringify(join(home, ".local", "bin", "codex-workflow"))));
  assert.ok(installed.includes('status_line = ["model", "project-root"]'));
  assert.ok(installed.includes('url = "https://example.test/mcp"'));
  const backups = readdirSync(configHome).filter((entry) => entry.endsWith(".bak"));
  assert.equal(backups.length, 1);
  const [backup] = backups;
  assert.ok(backup);
  assert.equal(readFileSync(join(configHome, backup), "utf8"), original);
  assert.equal(statSync(join(configHome, backup)).mode & 0o777, 0o600);
  run("check");
  run("install");
  assert.equal(read(), installed);
  assert.deepEqual(readdirSync(configHome).filter((entry) => entry.endsWith(".bak")), backups);
  run("uninstall");
  assert.equal(read(), original);
  run("uninstall");
  assert.equal(read(), original);
});

test("preserves a pre-existing registration and a user-owned status provider", (t) => {
  const original = `[tui]\n${provider}\n[mcp_servers.codex-workflow]\ncommand = "codex-workflow"\nargs = ["mcp"]\n`;
  const { run, read } = fixture(t, original);
  run("check");
  run("install");
  run("uninstall");
  assert.equal(read(), original);
});

test("fails without writing when the existing footer belongs to another provider", (t) => {
  const original = `[tui]\n${provider.replace('"codex-workflow"', '"another-server"')}\n`;
  const { configHome, run, read } = fixture(t, original);
  assert.match(run("install", 1).stderr, /different provider/);
  assert.equal(read(), original);
  assert.deepEqual(readdirSync(configHome), ["config.toml"]);
});

test("fails without writing when the existing MCP registration conflicts", (t) => {
  const original = '[mcp_servers.codex-workflow]\nurl = "https://example.test/mcp"\n';
  const { configHome, run, read } = fixture(t, original);
  assert.match(run("install", 1).stderr, /different command/);
  assert.equal(read(), original);
  assert.deepEqual(readdirSync(configHome), ["config.toml"]);
});

test("reports invalid TOML without exposing its contents", (t) => {
  const original = "test_api_key = synthetic-private-value\n";
  const { configHome, run, read } = fixture(t, original);
  const { stderr } = run("install", 1);
  assert.match(stderr, /contains invalid TOML/);
  assert.doesNotMatch(stderr, /synthetic-private-value/);
  assert.equal(read(), original);
  assert.deepEqual(readdirSync(configHome), ["config.toml"]);
});

test("handles dotted settings without editing table-like text in a multiline value", (t) => {
  const original = 'tui.notifications = false\nnotes = """\n[tui]\n"""\n';
  const { run, read } = fixture(t, original);
  run("install");
  run("check");
  assert.ok(read().startsWith(`tui.${provider}`));
  assert.ok(read().includes(original));
  run("uninstall");
  assert.equal(read(), original);
});

test("rolls back installer-owned values while preserving subsequent user edits", (t) => {
  const { config, run, read } = fixture(t, undefined, true);
  run("install");
  run("check");
  const withEdits = read()
    .replace(`${provider} # Managed by codex-workflow configure\n`, `$&notifications = false\n`)
    .replace('args = ["mcp"] # Managed by codex-workflow configure\n', '$&startup_timeout_sec = 45\n');
  writeFileSync(config, withEdits);
  run("uninstall");
  assert.equal(read(), withEdits.replace(`${provider} # Managed by codex-workflow configure\n`, ""));
  run("check", 1);
});

test("preserves comments added between installer-owned MCP settings on rollback", (t) => {
  const { config, run, read } = fixture(t);
  run("install");
  const comment = "# User note about the MCP arguments\n";
  writeFileSync(config, read().replace('args = ["mcp"]', `\n${comment}$&`));
  run("uninstall");
  assert.equal(read(), `\n${comment}`);
});
