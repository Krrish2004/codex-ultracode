import { listenMailbox } from "./cli/wake.js";

/** The native client owns stdin. Closing it releases the per-thread listener. */
async function main() {
  const runtime = process.env.CODEX_ULTRA_RUNTIME;
  const thread = process.env.CODEX_THREAD_ID;
  if (!runtime || !thread) throw new Error("Missing managed mailbox context");
  const close = await listenMailbox(runtime, thread, (run, status) => {
    process.stdout.write(run + " " + status + "\n");
  });
  try {
    for await (const _ of process.stdin) { /* only EOF is meaningful */ }
  } finally {
    await close();
  }
}
await main();
