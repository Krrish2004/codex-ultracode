// Emit pinned Node-free install commands from a complete signed release index.
import { readFileSync, writeFileSync } from "node:fs";
import { artifact } from "../bin/release.mjs";
const index=JSON.parse(readFileSync("release-index.json"));
const version=index.version;
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error("Invalid release version");
const base="https://github.com/Krrish2004/codex-ultracode/releases/download/v"+version;
const lines=["# Standalone setup "+version,"","Run one command for the target machine. These commands verify the release archive before launching its private Node runtime.",""];
for (const os of ["darwin","linux","win32"]) for(const cpu of ["arm64","x64"]) for(const suffix of os==="linux"?["-gnu","-musl"]:[""]) {
  const key=os+"-"+cpu+suffix;
  const {sha256}=artifact(index,version,key);
  const url=base+"/ultracode-"+key+".tgz";
  const command=os==="win32"?
    `& { $ErrorActionPreference='Stop'; $d=New-Item -Type Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid())); try { $p=Join-Path $d.FullName 'bundle.tgz'; Invoke-WebRequest -UseBasicParsing '${url}' -OutFile $p; if ((Get-FileHash $p -Algorithm SHA256).Hash -ne '${sha256}') { throw 'Archive mismatch' }; tar.exe -xzf $p -C $d.FullName; if ($LASTEXITCODE) { throw 'Extraction failed' }; Remove-Item $p; & "$d\\runtime\\node.exe" "$d\\bin\\codex-ultracode.mjs" setup; if ($LASTEXITCODE) { throw 'Setup failed' } } finally { Remove-Item -LiteralPath $d.FullName -Recurse -Force } }`:
    `(set -eu; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; cd "$d"; if command -v curl >/dev/null; then curl -qfsSL '${url}' -o bundle.tgz; else wget -O bundle.tgz '${url}'; fi; echo '${sha256}  bundle.tgz' | ${os==="darwin"?"shasum -a 256":"sha256sum"} -c -; tar -xzf bundle.tgz; rm bundle.tgz; ./runtime/node bin/codex-ultracode.mjs setup)`;
  lines.push("## "+key,"","~~~"+(os==="win32"?"powershell":"sh"),command,"~~~","");
}
writeFileSync("release/INSTALL.md",lines.join("\n"));
