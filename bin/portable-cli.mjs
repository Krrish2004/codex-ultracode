import { fileURLToPath } from "node:url";

process.env.BUN_PATH = fileURLToPath(new URL(
  process.platform === "win32" ? "../runtime/bun.exe" : "../runtime/bun", import.meta.url,
));
await import("../dist/cli.js");
