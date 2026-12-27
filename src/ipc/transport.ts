import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readTrustedFileSync, sameFile, trustedDirectory, trustedSocket, verifyPrivateFile } from "./permissions.js";

const SOCKET_LIMIT = 103;
const NONCE = /^[a-f0-9]{64}$/;
const MAX_FRAME = 1024;

interface UnixEndpoint { socket: string }
interface WindowsEndpoint { socket: string; keyFile: string; identity: string }
export type LocalEndpoint = UnixEndpoint | WindowsEndpoint;

interface Limits {
  requestBytes: number;
  replyBytes: number;
  timeoutMs: number;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function windowsEndpoint(dir: string, owner: string, kind: string, id: string, scope: string): WindowsEndpoint {
  const channel = hash(JSON.stringify([owner, dir, kind, id]));
  return {
    socket: "\\\\.\\pipe\\codex-workflow-" + channel,
    keyFile: path.join(dir, channel + ".key"),
    identity: JSON.stringify([channel, scope]),
  };
}

function checkSocketLength(socket: string): string {
  if (Buffer.byteLength(socket) > SOCKET_LIMIT) throw new Error("Workflow socket path is too long");
  return socket;
}

export function controlEndpoint(dataDir: string, runId: string, create: boolean, scope: string): LocalEndpoint {
  const root = trustedDirectory(dataDir, "owner-write", create).path;
  let dir = path.join(root, "control");
  if (process.platform === "win32") {
    const info = trustedDirectory(dir, "private", create);
    return windowsEndpoint(info.path, info.owner, "control", runId, scope);
  }
  // Keep the legacy socket name and short-path fallback for existing clients.
  const name = hash(root + "\0" + runId).slice(0, 32) + ".sock";
  if (Buffer.byteLength(path.join(dir, name)) > SOCKET_LIMIT) {
    const basename = "codex-workflow-" + process.getuid!();
    dir = path.join(tmpdir(), basename);
    if (process.platform === "darwin" && Buffer.byteLength(path.join(dir, name)) > SOCKET_LIMIT) {
      dir = path.join("/tmp", basename);
    }
  }
  trustedDirectory(dir, "private", create);
  // Preserve /tmp as a short socket alias when macOS resolves it to /private/tmp.
  return { socket: checkSocketLength(path.join(dir, name)) };
}

export function mailboxEndpoint(runtime: string, thread: string, project: string): LocalEndpoint {
  if (!path.isAbsolute(runtime) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(thread)) {
    throw new Error("Invalid workflow mailbox identity");
  }
  const dir = trustedDirectory(runtime, "private");
  if (process.platform === "win32") return windowsEndpoint(dir.path, dir.owner, "wake", thread, project);
  return { socket: checkSocketLength(path.join(runtime, thread + ".sock")) };
}

function readKey(endpoint: WindowsEndpoint): Buffer {
  const key = readTrustedFileSync(endpoint.keyFile, "private", 32);
  if (key.length !== 32) throw new Error("Invalid workflow IPC key");
  return key;
}

// Discovery is advisory. exchangeLocal repeats the endpoint check on use.
export function discoverLocal(endpoint: LocalEndpoint): string {
  if ("keyFile" in endpoint) {
    readKey(endpoint);
    // A crash can leave a key on disk after the OS removes the pipe. Open and
    // close without sending anything so discovery does not report that key.
    closeSync(openSync(endpoint.socket, "r+"));
  } else {
    trustedSocket(endpoint.socket);
  }
  return endpoint.socket;
}

function deadline(socket: Socket, timeoutMs: number): void {
  const timer = setTimeout(() => socket.destroy(new Error("Workflow IPC timed out")), timeoutMs);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

function receiveUnix(socket: Socket, maxBytes: number, done: (message: string) => void): void {
  let message = "";
  socket.on("data", (chunk: Buffer) => {
    if (message.length + chunk.length > maxBytes) socket.destroy(new Error("Invalid workflow IPC message"));
    else message += chunk.toString("latin1");
  });
  socket.once("end", () => { if (!socket.destroyed) done(message); });
}

// Windows named pipes use a challenge/response instead of Unix half-close
// framing. Encrypt application payloads to also protect against a relaying peer.
function frame(socket: Socket, callback: (fields: unknown[]) => void): void {
  let bytes = Buffer.alloc(0);
  function data(chunk: Buffer): void {
    if (bytes.length + chunk.length > MAX_FRAME) return void socket.destroy(new Error("Invalid workflow IPC message"));
    bytes = Buffer.concat([bytes, chunk]);
    const end = bytes.indexOf(10);
    if (end < 0) return;
    socket.off("data", data);
    try {
      if (end !== bytes.length - 1) throw new Error("Unexpected trailing IPC data");
      const fields: unknown = JSON.parse(bytes.subarray(0, end).toString("utf8"));
      if (!Array.isArray(fields)) throw new Error("Invalid workflow IPC frame");
      callback(fields);
    } catch {
      socket.destroy(new Error("Invalid workflow IPC frame"));
    }
  }
  socket.on("data", data);
}

function tag(key: Buffer, endpoint: WindowsEndpoint, label: string, client: string, server: string): Buffer {
  return createHmac("sha256", key).update(JSON.stringify([endpoint.identity, label, client, server])).digest();
}

function validTag(value: unknown, expected: Buffer): boolean {
  return typeof value === "string" && NONCE.test(value) && timingSafeEqual(Buffer.from(value, "hex"), expected);
}

function seal(key: Buffer, payload: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function unseal(key: Buffer, value: unknown, maxBytes: number): string {
  if (typeof value !== "string") throw new Error("Invalid workflow IPC payload");
  const packet = Buffer.from(value, "base64");
  if (packet.length < 28 || packet.length > 28 + maxBytes) throw new Error("Invalid workflow IPC payload size");
  const decipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
  decipher.setAuthTag(packet.subarray(12, 28));
  return Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]).toString("utf8");
}

function wire(fields: string[]): string {
  return JSON.stringify(fields) + "\n";
}

function serveWindows(socket: Socket, endpoint: WindowsEndpoint, key: Buffer, limits: Limits, handle: Handler): void {
  frame(socket, ([client, ...rest]) => {
    if (rest.length || typeof client !== "string" || !NONCE.test(client)) return void socket.destroy();
    const server = randomBytes(32).toString("hex");
    frame(socket, ([encrypted, ...extra]) => {
      if (extra.length) return void socket.destroy();
      const request = unseal(tag(key, endpoint, "request", client, server), encrypted, limits.requestBytes);
      respond(socket, limits, handle(request), (reply) => {
        socket.end(wire([seal(tag(key, endpoint, "reply", client, server), reply)]));
      });
    });
    socket.write(wire([server, tag(key, endpoint, "server", client, server).toString("hex")]));
  });
}

function requestWindows(socket: Socket, endpoint: WindowsEndpoint, key: Buffer, message: string, limits: Limits,
  resolve: (reply: string) => void): void {
  const client = randomBytes(32).toString("hex");
  frame(socket, ([server, proof, ...rest]) => {
    if (rest.length || typeof server !== "string" || !NONCE.test(server) ||
        !validTag(proof, tag(key, endpoint, "server", client, server))) return void socket.destroy();
    frame(socket, ([encrypted, ...extra]) => {
      if (extra.length) return void socket.destroy();
      resolve(unseal(tag(key, endpoint, "reply", client, server), encrypted, limits.replyBytes));
      socket.destroy();
    });
    socket.write(wire([seal(tag(key, endpoint, "request", client, server), message)]));
  });
  socket.write(wire([client]));
}

export async function exchangeLocal(endpoint: LocalEndpoint, message: string, limits: Limits): Promise<string> {
  const key = "keyFile" in endpoint ? readKey(endpoint) : undefined;
  if (!key) trustedSocket(endpoint.socket);
  if (Buffer.byteLength(message) > limits.requestBytes) throw new Error("Invalid workflow IPC request");
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socket);
    deadline(socket, limits.timeoutMs);
    socket.once("error", reject);
    if (key && "keyFile" in endpoint) {
      socket.once("close", () => reject(new Error("Invalid workflow IPC response or disconnected peer")));
      socket.once("connect", () => requestWindows(socket, endpoint, key, message, limits, resolve));
    } else {
      socket.once("close", () => resolve(""));
      receiveUnix(socket, limits.replyBytes, resolve);
      socket.once("connect", () => socket.end(message));
    }
  });
}

function listen(server: Server, socket: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: socket, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function bindUnix(server: Server, endpoint: UnixEndpoint, timeoutMs: number): Promise<void> {
  try {
    await listen(server, endpoint.socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    const original = trustedSocket(endpoint.socket);
    // The CLI holds a per-run lock. Probe without sending any application data.
    const refused = await new Promise<boolean>((resolve) => {
      const probe = createConnection(endpoint.socket);
      deadline(probe, timeoutMs);
      probe.once("connect", () => { probe.destroy(); resolve(false); });
      probe.once("error", (failure: NodeJS.ErrnoException) => resolve(failure.code === "ECONNREFUSED"));
    });
    if (!refused || !sameFile(original, trustedSocket(endpoint.socket))) throw error;
    unlinkSync(endpoint.socket);
    await listen(server, endpoint.socket);
  }
}

type Reply = string | undefined;
type Handler = (message: string) => Reply | Promise<Reply>;

function respond(socket: Socket, limits: Limits, result: ReturnType<Handler>, send: (reply: string) => void): void {
  function complete(reply: Reply): void {
    if (socket.destroyed) return;
    if (reply === undefined || Buffer.byteLength(reply) > limits.replyBytes) socket.destroy();
    else send(reply);
  }
  if (typeof result === "string" || result === undefined) complete(result);
  else void result.then(complete).catch(() => socket.destroy());
}

export async function listenLocal(endpoint: LocalEndpoint, limits: Limits, handle: Handler): Promise<() => Promise<void>> {
  const key = "keyFile" in endpoint ? randomBytes(32) : undefined;
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    deadline(socket, limits.timeoutMs);
    if (key && "keyFile" in endpoint) serveWindows(socket, endpoint, key, limits, handle);
    else receiveUnix(socket, limits.requestBytes, (message) => {
      try {
        respond(socket, limits, handle(message), (reply) => socket.end(reply));
      } catch {
        socket.destroy();
      }
    });
  });
  server.maxConnections = 64;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= (async () => {
      try {
        if ("keyFile" in endpoint) await rm(endpoint.keyFile, { force: true });
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          for (const socket of sockets) {
            if (!socket.writableEnded) socket.destroy();
          }
        });
      }
    })();
    return closing;
  }
  if (key && "keyFile" in endpoint) {
    // Named pipes vanish on process exit. The exclusive bind precedes replacing
    // a crashed listener's key, and closing removes the key before unbinding.
    await listen(server, endpoint.socket);
    const temporary = endpoint.keyFile + "." + randomUUID();
    try {
      if (lstatSync(endpoint.keyFile, { throwIfNoEntry: false })) readKey(endpoint);
      const file = await open(temporary, "wx", 0o600);
      try {
        await verifyPrivateFile(temporary, file);
        await file.writeFile(key);
      } finally {
        await file.close();
      }
      await rename(temporary, endpoint.keyFile);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      // Do not remove an untrusted or concurrently changed key on setup failure.
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw error;
    }
  } else {
    await bindUnix(server, endpoint, limits.timeoutMs);
  }
  return close;
}
