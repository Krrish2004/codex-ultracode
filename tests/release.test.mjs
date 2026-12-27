import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { artifact, target } from "../bin/release.mjs";
import { route } from "../bin/session.mjs";

test("signed release binds target, version, digest and length", () => {
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const version="0.2.0-rc.1", key=target("linux","arm64","glibc");
  const entry={size:1024,sha256:"a".repeat(64)};
  entry.signature=sign(null,Buffer.from([version,key,entry.size,entry.sha256].join("\n")),privateKey).toString("base64");
  const index={version,publicKey,artifacts:{[key]:entry}};
  assert.equal(artifact(index,version,key),entry);
  assert.throws(()=>artifact(index,"0.1.1",key));
  assert.throws(()=>artifact(index,version,target("linux","arm64","")));
  for (const change of [{size:1023},{sha256:"b".repeat(64)},{signature:""}]) {
    assert.throws(()=>artifact({...index,artifacts:{[key]:{...entry,...change}}},version,key));
  }
});
test("launcher preserves stock commands and explicit session choices",()=>{
  for(const cmd of ["exec","login","mcp","--help","completion"]) assert.equal(route(["-C",".",cmd]),null);
  for(const arg of ["--model=x","-mx","-p","resume","fork"]) assert.equal(route([arg,"x"]).explicitModel,true);
  assert.equal(route([]).explicitModel,false);
  assert.equal(route(["--","exec"]).prompt,"exec");
});

test("installer validates the downloaded bytes and target before handing off a release",async t=>{
  const { installRelease }=await import("../bin/release.mjs");
  const { createHash }=await import("node:crypto");
  const { execFileSync }=await import("node:child_process");
  const { mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync }=await import("node:fs");
  const { join }=await import("node:path");
  const { tmpdir }=await import("node:os");
  const root=mkdtempSync(join(tmpdir(),"test release "));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const key=target(),version="0.2.0-rc.1";
  const receipt={target:key,version};
  writeFileSync(join(root,".bundle.json"),JSON.stringify(receipt));
  execFileSync("tar",["-czf","test.tgz",".bundle.json"],{cwd:root});
  const body=readFileSync(join(root,"test.tgz"));
  const sha256=createHash("sha256").update(body).digest("hex");
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const signature=sign(null,Buffer.from([version,key,body.length,sha256].join("\n")),privateKey).toString("base64");
  writeFileSync(join(root,"release-index.json"),JSON.stringify({
    publicKey:publicKey.export({type:"spki",format:"pem"}),version,artifacts:{[key]:{size:body.length,sha256,signature}}
  }));
  t.mock.method(globalThis,"fetch",async url=>{
    assert.ok(url.endsWith("/v"+version+"/ultracode-"+key+".tgz"));
    return new Response(body);
  });
  let extracted;
  await installRelease(root,version,path=>{
    extracted=path;
    assert.deepEqual(JSON.parse(readFileSync(join(path,".bundle.json"))),receipt);
  });
  assert.ok(extracted && !existsSync(extracted));
  body[0]^=1;
  await assert.rejects(installRelease(root,version,()=>assert.fail("corrupt archive accepted")),/integrity/);
});
