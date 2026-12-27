import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const win = process.platform === "win32";
const exe = win ? ".exe" : "";
const runtime = join(app, "runtime");
const native = join(app, "native", "bin", "codex" + exe);
const cli = join(app, "bin", "portable-cli.mjs");
const options = new Set(["-C","--cd","-p","--profile","--model","-m","-c","--config","--enable","--disable","--sandbox","-s","--ask-for-approval","-a","-i","--image","--add-dir","--effort"]);
const utilities = new Set("agents exec e review login logout mcp mcp-server plugin app-server remote-control completion update doctor sandbox debug queue archive delete migrate-rollouts migrate-nfs-db unarchive exec-server features help".split(" "));

export function route(argv) {
  let cwd = process.cwd(), explicitModel = false, prompt = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (["-h","--help","--version","-V","--cloud","--remote","--worktree"].includes(arg.split("=")[0])) return null;
    if (arg === "--") { prompt = argv[i+1] || ""; break; }
    if (arg.startsWith("-")) {
      const opt = arg.split("=")[0];
      const value = arg.includes("=") ? arg.slice(opt.length+1) : options.has(opt) ? argv[++i] : undefined;
      if (opt === "-C" || opt === "--cd") cwd = resolve(value || ".");
      if (arg.startsWith("-C") && arg.length > 2) cwd = resolve(arg.slice(2));
      if (["--model","-m","-p","--profile"].includes(opt) || /^-[mp]./.test(arg)) explicitModel = true;
      continue;
    }
    if (utilities.has(arg)) return null;
    if (arg === "resume" || arg === "fork") explicitModel = true;
    prompt = arg;
    break;
  }
  return {cwd, explicitModel, prompt};
}

function launch() {
  const argv = process.argv.slice(2);
  const vendor = join(app,"node_modules","@openai","codex-" + process.platform + "-" + process.arch,"vendor");
  const tools = join(vendor,readdirSync(vendor)[0]);
  const stock = join(tools,"bin","codex"+exe);
  const env = {...process.env, BUN_PATH:join(runtime,"bun"+exe),
    PATH:[runtime,join(runtime,"git","bin"),join(tools,"codex-path"),join(app,"commands"),process.env.PATH].join(delimiter)};
  delete env.CODEX_ULTRA_AUTO_ROUTE;
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !env.CODEX_ULTRA_SESSION && route(argv);
  let dir;
  let client = stock;
  try {
    if (interactive) {
      const {cwd,explicitModel} = interactive;
      const home = resolve(env.CODEX_HOME || join(homedir(),".codex"));
      const settings = spawnSync(env.BUN_PATH,["--no-env-file","-e",
        'const f=Bun.file(process.argv.at(-1)); console.log(JSON.stringify(await f.exists()?Bun.TOML.parse(await f.text()):{}))',
        join(home,"config.toml")],{encoding:"utf8",env});
      if (settings.status !== 0) throw Error("Cannot parse Codex settings in " + home);
      const config = JSON.parse(settings.stdout);
      const compact = spawnSync(process.execPath,[cli,"agents","compact"],{cwd,env,encoding:"utf8"});
      if (compact.status !== 0 || !/^\d+$/.test(compact.stdout.trim())) throw Error("Cannot resolve project compaction");
      const flags = [];
      const override = key => config[key] !== undefined || argv.some(x=>x.replace(/^(?:--config=|-c=?)/,"").split("=")[0].trim()===key);
      if (!override("model_auto_compact_token_limit")) flags.push("-c","model_auto_compact_token_limit="+compact.stdout.trim());
      if (!explicitModel && !config.profile) {
        if (!override("model")) {
          env.CODEX_ULTRA_AUTO_ROUTE="1";
          flags.push("-m","gpt-6.2-sol");
        }
        if (!override("model_reasoning_effort")) flags.push("-c",'model_reasoning_effort="medium"');
      }
      if (existsSync(native)) {
        dir = mkdtempSync(join(win ? tmpdir() : "/tmp","codex-ultra."));
        writeFileSync(join(dir,"project"),cwd);
        delete env.CODEX_THREAD_ID;
        Object.assign(env,{CODEX_ULTRA_RUNTIME:dir,CODEX_ULTRA_SESSION:"1",CODEX_ULTRA_PROJECT:cwd,
          CODEX_ULTRA_NATIVE:"1",CODEX_ULTRA_WORKFLOW:join(app,"commands",win?"codex-workflow.exe":"codex-workflow")});
        client = native;
        if (!argv.includes("--no-daemon")) flags.push("--no-daemon");
      } else {
        console.error("Ultracode development build lacks the native panel. Run codex-workflow tui separately.");
      }
      argv.unshift(...flags);
    }
    const child = spawnSync(client,argv,{env,stdio:"inherit"});
    if (child.error) throw child.error;
    if (child.signal) process.kill(process.pid,child.signal);
    process.exitCode = child.status ?? 1;
  } finally {
    if (dir) rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) launch();
