#!/usr/bin/env node
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [action, ...args] = process.argv.slice(2);
if (action === "setup" || action === "uninstall") {
  const native = args.length === 1 && args[0] === "--native";
  const managed = existsSync(resolve(homedir(), ".local/share/codex-ultracode-installer/stock"));
  if (args.length && !native) {
    console.error("Usage: codex-ultracode setup [--native] | uninstall");
    process.exitCode = 2;
  } else if (!native && !managed) {
    try {
      const { portable } = await import("./portable.mjs");
      portable(root, action);
    } catch (error) {
      console.error("Ultracode:", error.message);
      process.exitCode = 1;
    }
  } else if (process.platform !== "linux" || process.arch !== "x64") {
    console.error("Native setup supports x86-64 Ubuntu and Debian.");
    process.exitCode = 1;
  } else {
    // npx prepends its own Codex dependency and project bins. Neither is
    // a stable target for codex-stock, and setup must use system utilities.
    const PATH = (process.env.PATH ?? "").split(":")
      .filter(dir => dir.startsWith("/") && !/\/node_modules\/\.bin\/?$/.test(dir)).join(":");
    const env = { ...process.env, PATH };
    if (env.CODEX_HOME) env.CODEX_HOME = resolve(env.CODEX_HOME);
    const result = spawnSync("bash", ["install.sh", action === "setup" ? "--package" : "--uninstall"], {
      cwd: root, stdio: "inherit", env,
    });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  }
} else if (action === "--version" || action === "-v") {
  console.log("codex-ultracode " + JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
} else {
  if (!action || action === "--help" || action === "-h") {
    console.log("Codex Ultracode\n  npx -y codex-ultracode@latest setup       Install or update Codex integration\n  npx -y codex-ultracode@latest uninstall   Remove the integration\n");
  }
  await import("../dist/cli.js");
}
