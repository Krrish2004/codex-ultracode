import { existsSync, readdirSync } from "node:fs";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const app=fileURLToPath(new URL("../",import.meta.url));
const runtime=join(app,"runtime");
const win=process.platform==="win32";
const ext=win?".exe":"";
const git=join(runtime,"git");
const vendor=join(app,"node_modules","@openai","codex-"+process.platform+"-"+process.arch,"vendor");
process.env.BUN_PATH=join(runtime,"bun"+ext);
if (existsSync(vendor)) {
  const tools=join(vendor,readdirSync(vendor)[0]);
  process.env.CODEX_WORKFLOW_CODEX_COMMAND ??= join(tools,"bin","codex"+ext);
  process.env.PATH=[runtime,join(tools,"codex-path"),join(tools,"bin"),process.env.PATH].join(delimiter);
}
if (existsSync(git)) {
  const helpers=join(git,win?"mingw64/libexec/git-core":"libexec/git-core");
  process.env.CODEX_WORKFLOW_GIT_PATH=join(git,"bin","git"+ext);
  process.env.CODEX_WORKFLOW_GIT_EXEC_PATH=helpers;
  process.env.PATH=[join(git,"bin"),process.env.PATH].join(delimiter);
}
await import("../dist/cli.js");
