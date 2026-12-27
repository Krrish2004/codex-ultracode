import { createHash, verify } from "node:crypto";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";

export function target(os=process.platform, cpu=process.arch, libc=process.report.getReport().header.glibcVersionRuntime) {
  if (!["win32","linux","darwin"].includes(os) || !["arm64","x64"].includes(cpu)) throw Error("Unsupported target "+os+"/"+cpu);
  return os+"-"+cpu+(os==="linux"?(libc?"-gnu":"-musl"):"");
}
export function artifact(index,version,key) {
  const entry=index.artifacts[key];
  if (index.version!==version || !entry || !Number.isSafeInteger(entry.size) || entry.size<1 ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) || !verify(null,Buffer.from([version,key,entry.size,entry.sha256].join("\n")),index.publicKey,Buffer.from(entry.signature,"base64")))
    throw Error("Missing or invalid signed release for "+key);
  return entry;
}

export async function installRelease(root,version,install) {
  const key=target();
  const entry=artifact(JSON.parse(readFileSync(join(root,"release-index.json"))),version,key);
  const dir=mkdtempSync(join(tmpdir(),"ultracode-"));
  try {
    const archive=join(dir,"bundle.tgz");
    const response=await fetch("https://github.com/Krrish2004/codex-ultracode/releases/download/v"+version+"/ultracode-"+key+".tgz",
      {signal:AbortSignal.timeout(15*60*1000)});
    if (!response.ok) throw Error("Release download failed: "+response.status);
    const hash=createHash("sha256");
    let bytes=0;
    await pipeline(response.body,async function* (stream){
      for await (const chunk of stream) {
        bytes+=chunk.length;
        if (bytes>entry.size) throw Error("Release exceeds signed size");
        hash.update(chunk);
        yield chunk;
      }
    },createWriteStream(archive,{flags:"wx"}));
    if (bytes!==entry.size || hash.digest("hex")!==entry.sha256) throw Error("Release integrity check failed");
    const payload=join(dir,"app");
    mkdirSync(payload);
    const tar=process.platform==="win32"?join(process.env.SystemRoot,"System32","tar.exe"):"tar";
    const unpack=spawnSync(tar,["-xzf",archive,"-C",payload],{stdio:"inherit"});
    if (unpack.status!==0) throw Error("Cannot extract verified archive");
    const receipt=JSON.parse(readFileSync(join(payload,".bundle.json")));
    if (receipt.target!==key || receipt.version!==version) throw Error("Wrong bundle target or version");
    install(payload);
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:3});}
}
