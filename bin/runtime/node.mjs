import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

export function privateNode(stage, runtime) {
  const win = process.platform==="win32";
  const musl = process.platform==="linux" && !process.report.getReport().header.glibcVersionRuntime;
  const base = "node-v24.24.0-" + (win?"win":process.platform)+"-"+process.arch+(musl?"-musl":"");
  const name = base+(win?".zip":".tar.gz");
  const checks = readFileSync(new URL("node.sha256",import.meta.url),"utf8").trim().split("\n");
  const hash = checks.find(line=>line.endsWith("  "+name))?.split(" ")[0];
  const binary=win?"node.exe":"node";
  if (!hash) {
    if (!musl || process.arch!=="arm64" || process.versions.node.split(".")[0]!=="24") throw Error("Missing locked Node for "+base);
    copyFileSync(process.execPath,join(runtime,binary));
    return;
  }
  const archive = join(stage,name);
  const result=spawnSync(process.platform==="win32"?"curl.exe":"curl",
    ["-qfsSL","--retry","2","--max-time","180","-o",archive,"https://nodejs.org/dist/v24.24.0/"+name],{stdio:"inherit"});
  if (result.status!==0 || createHash("sha256").update(readFileSync(archive)).digest("hex")!==hash)
    throw Error("Cannot verify "+name);
  const wanted=base+(win?"/node.exe":"/bin/node");
  const extract=spawnSync("tar",["-xf",archive,"-C",stage,wanted,base+"/LICENSE"],{stdio:"inherit"});
  if (extract.status!==0) throw Error("Cannot unpack Node");
  copyFileSync(join(stage,wanted),join(runtime,binary));
  copyFileSync(join(stage,base,"LICENSE"),join(runtime,"NODE-LICENSE"));
  if (!win) chmodSync(join(runtime,binary),0o755);
}
