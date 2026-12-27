import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { controlEndpoint, discoverLocal, exchangeLocal, listenLocal } from "../src/ipc/transport.js";

const limits = { requestBytes: 32, replyBytes: 32, timeoutMs: 1000 };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "wf-ipc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("local endpoints isolate simultaneous runs, bound messages, and close after incomplete clients", async (t) => {
  const dir = await fixture(t);
  const first = controlEndpoint(dir, "first", true, "project/thread");
  const second = controlEndpoint(dir, "second", true, "project/thread");
  const received: string[] = [];
  const closeFirst = await listenLocal(first, limits, (message) => { received.push(message); return "one"; });
  const closeSecond = await listenLocal(second, limits, () => "two");
  try {
    assert.notEqual(discoverLocal(first), discoverLocal(second));
    assert.deepEqual(await Promise.all([
      exchangeLocal(first, "status", limits),
      exchangeLocal(second, "status", limits),
    ]), ["one", "two"]);
    await assert.rejects(exchangeLocal(first, "x".repeat(33), limits), /request/i);
    const peer = createConnection(first.socket);
    peer.on("error", () => peer.destroy());
    await once(peer, "connect");
    peer.write("incomplete");
    const disconnected = new Promise<void>(resolve => peer.once("close", () => resolve()));
    await closeFirst();
    await disconnected;
    assert.deepEqual(received, ["status"]);
    await assert.rejects(exchangeLocal(first, "status", limits));
    assert.equal(await exchangeLocal(second, "status", limits), "two");
  } finally {
    await Promise.all([closeFirst(), closeSecond()]);
  }
});

test("Unix transport remains compatible with command and reply framed by EOF", { skip: process.platform === "win32" }, async (t) => {
  const dir = await fixture(t);
  const endpoint = controlEndpoint(dir, "legacy", true, "");
  const close = await listenLocal(endpoint, limits, (request) => request === "status" ? "running" : undefined);
  try {
    const peer = createConnection(endpoint.socket, () => peer.end("status"));
    const chunks: Buffer[] = [];
    peer.on("data", (buffer: Buffer) => chunks.push(buffer));
    await once(peer, "end");
    assert.equal(Buffer.concat(chunks).toString(), "running");
  } finally {
    await close();
  }
});

test("Windows rejects mismatched identity and clients lacking the key", { skip: process.platform !== "win32" }, async (t) => {
  const dir = await fixture(t);
  const endpoint = controlEndpoint(dir, "run", true, "project/thread");
  const foreign = controlEndpoint(dir, "run", false, "project/foreign");
  let requests = 0;
  const close = await listenLocal(endpoint, limits, () => { requests++; return "accepted"; });
  try {
    assert.equal(endpoint.socket, foreign.socket);
    await assert.rejects(exchangeLocal(foreign, "cancel", limits), /response|disconnect/i);
    const peer = createConnection(endpoint.socket);
    await once(peer, "connect");
    peer.write(JSON.stringify(["a".repeat(64)]) + "\n");
    await once(peer, "data");
    peer.on("error", () => peer.destroy());
    const rejected = new Promise<void>(resolve => peer.once("close", () => resolve()));
    peer.write('["cancel"]\n');
    await rejected;
    assert.equal(requests, 0);
    assert.equal(await exchangeLocal(endpoint, "status", limits), "accepted");
    assert.equal(requests, 1);
  } finally {
    await close();
  }
});

test("Windows clients authenticate the listener before sending the request", { skip: process.platform !== "win32" }, async (t) => {
  const dir = await fixture(t);
  const endpoint = controlEndpoint(dir, "run", true, "project/thread");
  assert.ok("keyFile" in endpoint);
  const close = await listenLocal(endpoint, limits, () => "ok");
  const stale = await readFile(endpoint.keyFile);
  await close();
  await writeFile(endpoint.keyFile, stale, { flag: "wx", mode: 0o600 });
  let received = "";
  const impostor = createServer(peer => {
    peer.on("error", () => peer.destroy());
    peer.on("data", (bytes) => {
      received += bytes.toString();
      peer.write(JSON.stringify(["b".repeat(64), "c".repeat(64)]) + "\n");
    });
  });
  impostor.listen(endpoint.socket);
  await once(impostor, "listening");
  try {
    await assert.rejects(exchangeLocal(endpoint, "cancel", limits));
    assert.match(received, /^\["[a-f0-9]{64}"\]\n$/);
  } finally {
    await new Promise<void>(resolve => impostor.close(() => resolve()));
  }
  const recovered = await listenLocal(endpoint, limits, () => "ok");
  try {
    assert.notDeepEqual(await readFile(endpoint.keyFile), stale);
    assert.equal(await exchangeLocal(endpoint, "status", limits), "ok");
  } finally {
    await recovered();
  }
});
