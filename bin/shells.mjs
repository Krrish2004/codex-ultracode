import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";

const begin = "# >>> Codex Ultracode >>>";
const end = "# <<< Codex Ultracode <<<";
const commands = "setup update uninstall doctor rollback";
const workflows = "ask implement run demo tui runs show resume agents ultracode compose doctor serve mcp";
const home = homedir();
const prefix = "$HOME/.local/share/codex-dynamic-workflows/commands";
const unix = 'export PATH="' + prefix + ':$HOME/.local/bin:$PATH"';
const completions = {
  ".profile": unix,
  ".bashrc": unix + '\nif [ -n "$BASH_VERSION" ]; then\n  source "' + prefix + '/codex.bash"\n  complete -W "' + commands + '" codex-ultracode\n  complete -W "' + workflows + '" codex-workflow\nfi',
  ".zshrc": unix + '\nautoload -Uz compinit\n(( $+functions[compdef] )) || compinit -i\nsource "' + prefix + '/codex.zsh"\ncompdef "_arguments \'1:command:(' + commands + ')\'" codex-ultracode\ncompdef "_arguments \'1:command:(' + workflows + ')\'" codex-workflow',
  ".config/fish/conf.d/codex-ultracode.fish": 'fish_add_path --move --prepend "' + prefix + '" "$HOME/.local/bin"\nsource "' + prefix + '/codex.fish"\ncomplete -c codex-ultracode -f -a "' + commands + '"\ncomplete -c codex-workflow -f -a "' + workflows + '"',
};
function edit(file, body, uninstall, previous, changes) {
  const present = existsSync(file);
  if (!present && uninstall) return;
  if (present && !lstatSync(file).isFile()) throw Error("Cannot safely edit profile " + file);
  const source = present ? readFileSync(file,"utf8") : "";
  const old = previous?.[file];
  if (source.includes(begin) && (!old || !source.includes(old.block))) throw Error("Modified profile block in " + file);
  const clean = old ? source.replace(old.block,"") : source;
  const block = (clean && !clean.endsWith("\n") ? "\n" : "") + [begin,body,end,""].join("\n");
  const next = uninstall ? clean : clean + block;
  const created = old?.created ?? !present;
  if (next !== source) {
    mkdirSync(dirname(file), { recursive:true });
    if (uninstall && !next && created) unlinkSync(file);
    else writeFileSync(file,next,{mode:0o600});
    changes.push(() => present ? writeFileSync(file,source) : unlinkSync(file));
  }
  return {block,created};
}

export function profiles(uninstall, previous, changes) {
  const files = {};
  if (process.env.CODEX_ULTRA_TEST_HOME === home && process.platform === "win32") return {files};
  if (process.platform === "win32") {
    const dir = join(home,".local","share","codex-dynamic-workflows","commands");
    const ps = (script, extra={}) => {
      const r = spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",'$ErrorActionPreference="Stop"; '+script],
        {env:{...process.env,...extra},encoding:"utf8"});
      if (r.status !== 0) throw Error(r.stderr || "Cannot update Windows user PATH");
      return r.stdout.trim();
    };
    const original = ps('[Environment]::GetEnvironmentVariable("Path","User")');
    const managed = previous?.pathOwned ?? !original.split(";").some(p=>p.toLowerCase()===dir.toLowerCase());
    const parts = original.split(";").filter(p=>p && p.toLowerCase()!==dir.toLowerCase());
    const set = value => ps('[Environment]::SetEnvironmentVariable("Path",$env:UC_NEW_PATH,"User")',{UC_NEW_PATH:value});
    if (managed) {
      set(uninstall ? parts.join(";") : [dir,...parts].join(";"));
      changes.push(()=>set(original));
    }
    const docs = ps('[Environment]::GetFolderPath("MyDocuments")');
    if (!docs) throw Error("Cannot resolve Windows Documents directory");
    const body = '. "$HOME\\.local\\share\\codex-dynamic-workflows\\commands\\codex.ps1"\n' +
      [ ["codex-ultracode",commands],["codex-workflow",workflows] ].map(([tool,list])=>
        "Register-ArgumentCompleter -Native -CommandName "+tool+" -ScriptBlock { param($wordToComplete) '"+list+"' -split ' ' | Where-Object { $_ -like ($wordToComplete+'*') } }").join("\n");
    for (const folder of ["PowerShell","WindowsPowerShell"]) {
      const file = join(docs,folder,"profile.ps1");
      files[file] = edit(file, body, uninstall, previous?.files, changes);
    }
    return {files,pathOwned:managed};
  }
  for (const [name,body] of Object.entries(completions)) {
    const file = join(home,name);
    files[file] = edit(file,body,uninstall,previous?.files,changes);
  }
  return {files};
}
