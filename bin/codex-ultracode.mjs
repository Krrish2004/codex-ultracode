#!/usr/bin/env node
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const [action,...args] = process.argv.slice(2);
const app = join(homedir(),".local/share/codex-dynamic-workflows");
const version = JSON.parse(readFileSync(join(root,"package.json"))).version;
if (["setup","update","uninstall","rollback"].includes(action)) {
  try {
    if (args.length && !(args.length===1 && args[0]==="--native" && action==="setup"))
      throw Error("Usage: codex-ultracode setup | update | rollback | uninstall");
    const {portable} = await import("./portable.mjs");
    const {installRelease} = await import("./release.mjs");
    if (action==="uninstall" || action==="rollback") portable(root,action);
    else if (existsSync(join(root,"release-index.json"))) await installRelease(root, version, payload => portable(root,"setup",payload));
    else if (existsSync(join(root,".bundle.json"))) {
      if (action==="update") throw Error("Run setup from the newer archive or npx -y codex-ultracode@latest setup once released.");
      portable(root,"setup",root);
    }
    else if (process.env.CODEX_ULTRA_DEVELOPMENT==="1") portable(root,"setup");
    else throw Error("Missing release index. Use a complete signed release. Source maintainers can run npm run bundle.");
  } catch (e) {
    console.error("Ultracode:",e.message);
    process.exitCode=1;
  }
} else if (action==="doctor") {
  const exe = process.platform==="win32"?".exe":"";
  const result = {installed:existsSync(join(app,".portable.json")), version, paths:{}, defaults:{
    planning:"gpt-6.3-astra",decision:"gpt-6.3-astra",other:"gpt-6.2-sol",effort:"medium",autoCompactTokens:400000
  }};
  for (const [key,path] of Object.entries({node:"runtime/node",bun:"runtime/bun",native:"native/bin/codex",git:"runtime/git/bin/git"})) {
    const cmd=join(app,path+exe);
    const check=spawnSync(cmd,["--version"],{encoding:"utf8",timeout:60000});
    result.paths[key]={path:cmd,ok:check.status===0,error:check.error?.code,version:check.stdout?.trim()};
  }
  const cache = join(process.env.CODEX_HOME || join(homedir(),".codex"),"models_cache.json");
  let models;
  try { models=JSON.parse(readFileSync(cache,"utf8")).models; } catch { /* first launch or offline */ }
  result.catalog = {};
  for (const id of [result.defaults.planning,result.defaults.other]) {
    const item = Array.isArray(models) && models.find(m=>m?.slug===id);
    const window = item?.context_window;
    const requested = result.defaults.autoCompactTokens;
    // Codex 0.180.0 protocol ModelInfo::auto_compact_token_limit caps at 90%.
    const limit = Number.isSafeInteger(window) && window>0 ? Math.min(requested,Math.floor(window*9/10)) : null;
    result.catalog[id]={
      source:"cached model defaults", validation:!Array.isArray(models)?"deferred":!item?"missing":
        item.supported_reasoning_levels?.some(x=>x.effort==="medium")?"medium supported":"check effort",
      contextWindow:window??null, requested, estimatedDefaultLimit:limit,
      limited:limit===null?null:limit<requested
    };
  }
  result.ready=result.installed && Object.values(result.paths).every(x=>x.ok);
  console.log(JSON.stringify(result,null,args.includes("--json")?0:2));
  if (!result.ready) process.exitCode=1;
} else if (action==="--version" || action==="-v") console.log("codex-ultracode "+version);
else if (!action || action==="--help" || action==="-h") console.log("Codex Ultracode\n  npx -y codex-ultracode@latest setup\n  codex-ultracode update | doctor --json | rollback | uninstall");
else await import("../dist/cli.js");
