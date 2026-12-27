// Run on the target after building the patched Codex and matching exec server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "../bin/portable.mjs";
import { target } from "../bin/release.mjs";
const root=process.cwd();
const os=process.platform;
const ext=os==="win32"?".exe":"";
const triplet=target();
const source=resolve(process.env.ULTRACODE_NATIVE_DIR || "native/bin");
const dest=resolve(process.env.ULTRACODE_RELEASE_DIR || "release");
const tmp=mkdtempSync(join(tmpdir(),"uc-build-"));
const bundle=join(tmp,"app");
const version=JSON.parse(readFileSync("package.json")).version;
const exec=(exe,args,cwd=root)=>execFileSync(exe,args,{cwd,encoding:"utf8",timeout:300000});
const digest=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
try {
  const client=join(source,"codex"+ext);
  const server=join(source,"codex-exec-server"+ext);
  if (!existsSync(client) || !existsSync(server)) throw Error("Build patched codex and codex-exec-server in "+source);
  build(root,bundle,tmp);
  const dir=join(bundle,"native/bin");
  const vendor=join(bundle,"node_modules/@openai","codex-"+os+"-"+process.arch,"vendor");
  const tools=join(vendor,readdirSync(vendor)[0]);
  cpSync(tools,join(bundle,"native"),{recursive:true});
  for (const file of ["LICENSE","NOTICE"]) copyFileSync(join("native",file),join(bundle,"native",file));
  copyFileSync(client,join(dir,"codex"+ext));
  for (const bin of [dir,join(tools,"bin")]) copyFileSync(server,join(bin,"codex-exec-server"+ext));
  const stock=exec(join(tools,"bin","codex"+ext),["--version"]).trim();
  if (exec(join(dir,"codex"+ext),["--version"]).trim()!==stock) throw Error("Stock and integrated Codex versions differ");
  const git=join(bundle,"runtime/git");
  if (process.env.ULTRACODE_GIT_DIR) cpSync(process.env.ULTRACODE_GIT_DIR,git,{recursive:true,verbatimSymlinks:true});
  else {
    if (triplet.endsWith("-musl")) throw Error("Provide a musl Git build via ULTRACODE_GIT_DIR");
    const entry=JSON.parse(readFileSync("bin/runtime/git.json"))[os+"-"+process.arch];
    const file=join(tmp,"git.tgz");
    exec("curl",["-qfsSL","--retry","2","-o",file,entry.url]);
    if (digest(file)!==entry.checksum) throw Error("Git archive checksum mismatch");
    mkdirSync(git);
    exec("tar",["-xzf",file,"-C",git]);
  }
  const gitVersion=exec(join(git,"bin/git"+ext),["--version"]).trim();
  if (os==="win32") copyFileSync(join(source,"codex-workflow.exe"),join(bundle,"runtime/codex-workflow.exe"));
  const receipt={target:triplet,version,stock,gitVersion,patch:digest("native/ultracode.patch"),
    node:exec(join(bundle,"runtime/node"+ext),["--version"]).trim(),bun:exec(join(bundle,"runtime/bun"+ext),["--version"]).trim()};
  writeFileSync(join(bundle,".bundle.json"),JSON.stringify(receipt,null,2));
  if (os==="win32") writeFileSync(join(bundle,"setup.cmd"),'@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0bin\\codex-ultracode.mjs" setup\r\n');
  else writeFileSync(join(bundle,"setup"),'#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./runtime/node bin/codex-ultracode.mjs setup\n',{mode:0o755});
  mkdirSync(dest,{recursive:true});
  const archive=join(dest,"ultracode-"+triplet+".tgz");
  exec("tar",[...(os==="darwin"?["--options","gzip:compression-level=1"]:[]),"-czf",archive,"-C",bundle,"."]);
  const hash=digest(archive);
  writeFileSync(archive+".sha256",hash+"  ultracode-"+triplet+".tgz\n");
  console.log(receipt,archive,hash);
} finally {rmSync(tmp,{force:true,recursive:true,maxRetries:3});}
