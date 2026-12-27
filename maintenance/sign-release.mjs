// Trusted release job only. Keep the signing key outside artifacts and npm packages.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createReadStream,readFileSync,statSync,writeFileSync } from "node:fs";
import { join } from "node:path";
const version=JSON.parse(readFileSync("package.json")).version;
const target=process.argv[2];
if (target && (!/^\d+\.\d+\.\d+-rc\.\d+$/.test(version) || !/^((darwin|win32)-(arm64|x64)|linux-(arm64|x64)-(gnu|musl))$/.test(target)))
  throw Error("Single-target signing requires a valid RC version and platform");
const key=target && !process.env.ULTRACODE_SIGNING_KEY_FILE
  ? generateKeyPairSync("ed25519").privateKey
  : createPrivateKey(readFileSync(process.env.ULTRACODE_SIGNING_KEY_FILE));
if (key.asymmetricKeyType!=="ed25519") throw Error("Expected an Ed25519 signing key");
const index={version,publicKey:createPublicKey(key).export({format:"pem",type:"spki"}),artifacts:{}};
for (const os of ["darwin","win32","linux"]) for(const arch of ["x64","arm64"]) for(const suffix of os==="linux"?["-gnu","-musl"]:[""]){
  const name=os+"-"+arch+suffix;
  if (target && target!==name) continue;
  const file=join("release","ultracode-"+name+".tgz");
  const size=statSync(file).size;
  const hash=createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256=hash.digest("hex");
  const signature=sign(null,Buffer.from([version,name,size,sha256].join("\n")),key).toString("base64");
  index.artifacts[name]={size,sha256,signature};
}
writeFileSync("release-index.json",JSON.stringify(index,null,2)+"\n");
