// Exercise the npm artifact outside the source tree without touching the developer's Codex home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunTarget } from "../bin/portable.mjs";

const locks = JSON.parse(readFileSync("bin/runtime/npm-lock.json")).packages;
for (const platform of ["linux", "darwin", "win32"]) {
  for (const arch of ["arm64", "x64"]) {
    for (const musl of platform === "linux" ? [true, false] : [false]) {
      const entry = locks["node_modules/" + bunTarget(platform, arch, musl)];
      assert.ok(entry.integrity && entry.os.includes(platform) && entry.cpu.includes(arch));
      if (entry.libc) assert.ok(entry.libc.includes(musl ? "musl" : "glibc"));
    }
  }
}
assert.throws(() => bunTarget("win32", "ia32"), /Unsupported platform/);

const dir = mkdtempSync(join(tmpdir(), "uc-"));
const home = join(dir, "test home");
const config = join(dir, "config dir");
const file = join(config, "config.toml");
const app = join(home, ".local/share/codex-dynamic-workflows");
const cli = join(home, ".local/bin/codex-workflow" + (process.platform === "win32" ? ".cmd" : ""));
const env = { ...process.env, HOME: home, CODEX_ULTRA_TEST_HOME: home, CODEX_ULTRA_DEVELOPMENT:"1", USERPROFILE: home, CODEX_HOME: config, CODEX_WORKFLOW_HOME: join(dir, "data") };
const pkg = JSON.parse(readFileSync("package.json"));
const tar = join(dir, pkg.name + "-" + pkg.version + ".tgz");
const original = 'model = "test"\n';
const read = path => readFileSync(path, "utf8");
function npm(cwd, args, fail = false) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd, env, encoding: "utf8", timeout: 240000,
  });
  console.log(result.stdout, result.stderr);
  assert.equal(result.status, fail ? 1 : 0);
}
function invoke(action, fail) {
  npm(dir, ["exec", "-y", "--package=" + tar, "--", "codex-ultracode", action], fail);
}
try {
  mkdirSync(home);
  mkdirSync(config);
  npm(process.cwd(), ["pack", "--pack-destination", dir]);
  writeFileSync(file, original);
  invoke("setup");
  const installed = read(file);
  assert.match(installed, /mcp_servers.codex-workflow/);
  assert.ok(installed.includes(original));
  assert.ok(existsSync(cli) && existsSync(join(app, "web/index.html")) && existsSync(join(app, "dist/cli.js")));
  for (const name of ["ultracode", "codex-dynamic-workflows"]) {
    assert.ok(existsSync(join(config, "skills", name, "SKILL.md")));
  }
  const command = JSON.parse(installed.match(/^command = (.+?) #/m)[1]);
  const args = JSON.parse(installed.match(/^args = (.+?) #/m)[1]);
  const input = [
    {jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"integration",version:"1"}}},
    {jsonrpc:"2.0",method:"notifications/initialized"},
    {jsonrpc:"2.0",id:2,method:"tools/list",params:{}}
  ].map(x=>JSON.stringify(x)).join("\n")+"\n";
  const mcp = spawnSync(command,args,{cwd:dir,env,input,encoding:"utf8",timeout:15000});
  assert.equal(mcp.status,0,mcp.stderr);
  const replies = mcp.stdout.trim().split("\n").map(line=>JSON.parse(line));
  assert.ok(replies.find(x=>x.id===2)?.result.tools.some(tool=>tool.name==="ask"),mcp.stdout);
  assert.equal(args.pop(), "mcp");
  const check = spawnSync(command, [...args, "demo", "--json"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).stats.agentCount, 5);
  invoke("setup");
  assert.equal(read(file), installed);
  invoke("rollback");
  assert.equal(read(file),installed);
  const threshold=spawnSync(command,[...args,"agents","compact"],{cwd:dir,env,encoding:"utf8"});
  assert.equal(threshold.stdout.trim(),"400000");
  if (process.platform!=="win32") assert.equal(read(join(home,".zshrc")).split("# >>> Codex Ultracode >>>").length,2);
  const conflict = original + '[mcp_servers.codex-workflow]\ncommand = "another-server"\n';
  writeFileSync(file, conflict);
  invoke("setup", true);
  assert.equal(read(file), conflict);
  assert.ok(existsSync(cli) && existsSync(join(app, ".portable.json")));
  writeFileSync(file, installed);
  const saved = read(cli);
  writeFileSync(cli, "user edit");
  invoke("uninstall", true);
  assert.equal(read(cli), "user edit");
  writeFileSync(cli, saved);
  invoke("uninstall");
  assert.equal(read(file), original);
  assert.ok(!existsSync(cli) && !existsSync(app));
  assert.ok(!existsSync(join(config, "skills/ultracode")));
  invoke("uninstall");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
