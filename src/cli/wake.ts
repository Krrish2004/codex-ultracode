import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";

export function mailbox(thread = process.env.CODEX_THREAD_ID): string | undefined {
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  if (!runtime || !thread || !/^[a-f0-9-]{36}$/i.test(thread)) return;
  const socket = path.join(runtime, thread + ".sock");
  try {
    const dir = lstatSync(runtime);
    if (dir.isDirectory() && dir.uid === process.getuid?.() && !(dir.mode & 0o077) && lstatSync(socket).isSocket()) return socket;
  } catch { /* A closed launcher has no mailbox. */ }
}

// No task text or model output crosses this channel. The parent retrieves the
// result separately through MCP, which checks its project and thread ownership.
export async function wake(runId: string, status: string, thread = process.env.CODEX_THREAD_ID): Promise<boolean> {
  const socket = mailbox(thread);
  if (!socket || !/^wf_[a-zA-Z0-9_-]{2,61}$/.test(runId) ||
      !["completed","partial","failed","cancelled","interrupted"].includes(status)) return false;
  return new Promise(resolve => {
    const client = createConnection(socket);
    const finish = (ack: boolean) => { client.destroy(); resolve(ack); };
    client.setTimeout(2000, () => finish(false));
    client.once("error", () => finish(false));
    client.once("connect", () => client.end(runId + " " + status));
    let reply = "";
    client.on("data", bytes => { reply += bytes; if (reply.length > 2) finish(false); });
    client.once("close", () => finish(reply === "ok"));
  });
}
