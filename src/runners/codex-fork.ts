import type { ThreadOptions } from "@openai/codex-sdk";
import { spawnAgentProcess } from "./spawn-process.js";

const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024 * 1024;

export interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
}

export interface CodexTurn {
  finalResponse: string;
  usage: CodexUsage | null;
}

interface ForkRequest {
  command: string;
  sessionId: string;
  prompt: string;
  options: ThreadOptions;
  disabledMcp: string[];
  schemaFile?: string;
  signal: AbortSignal | undefined;
  timedOut: () => boolean;
  timeoutMs: number;
  onSession: (id: string) => void;
}

/** The SDK can resume a session but not fork one, so this calls `codex exec fork` with matching flags. */
export async function runCodexFork(request: ForkRequest): Promise<CodexTurn> {
  const raw = await spawnAgentProcess({
    command: request.command,
    args: forkArgs(request),
    cwd: request.options.workingDirectory ?? process.cwd(),
    // The viewer finds sessions by this originator.
    env: { ...process.env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_sdk_ts" },
    stdin: request.prompt,
    maxStdoutBytes: MAX_STDOUT_BYTES,
    maxStderrBytes: MAX_STDERR_BYTES,
    label: "Codex",
    signal: request.signal,
    timedOut: request.timedOut,
    timeoutMs: request.timeoutMs,
    normalizeSpawnError: (error) => (error as NodeJS.ErrnoException).code === "ENOENT"
      ? new Error(`Codex CLI not found at "${request.command}"`) : error,
  });
  return parseCodexEvents(raw.stdout, raw.stderr, raw.code, request.onSession);
}

export function forkArgs({ options, sessionId, disabledMcp, schemaFile }: ForkRequest): string[] {
  const config = (key: string, value: string | boolean) => ["--config", `${key}=${JSON.stringify(value)}`];
  const web = options.webSearchMode ?? (options.webSearchEnabled === undefined ? undefined : options.webSearchEnabled ? "live" : "disabled");
  return [
    "exec",
    ...disabledMcp.flatMap((name) => config(`mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled`, false)),
    ...(options.sandboxMode ? ["--sandbox", options.sandboxMode] : []),
    ...(options.workingDirectory ? ["--cd", options.workingDirectory] : []),
    ...(options.additionalDirectories ?? []).flatMap((dir) => ["--add-dir", dir]),
    ...(options.modelReasoningEffort ? config("model_reasoning_effort", options.modelReasoningEffort) : []),
    ...(options.networkAccessEnabled !== undefined ? config("sandbox_workspace_write.network_access", options.networkAccessEnabled) : []),
    ...(web ? config("web_search", web) : []),
    ...(options.approvalPolicy ? config("approval_policy", options.approvalPolicy) : []),
    "fork", "--json",
    ...(options.model ? ["--model", options.model] : []),
    ...(options.skipGitRepoCheck ? ["--skip-git-repo-check"] : []),
    ...(schemaFile ? ["--output-schema", schemaFile] : []),
    "--", sessionId, "-",
  ];
}

export function parseCodexEvents(stdout: string, stderr: string, code: number | null, onSession: (id: string) => void): CodexTurn {
  let finalResponse = "";
  let usage: CodexUsage | null = null;
  let failure: string | undefined;
  let completed = false;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: { type?: string; thread_id?: string; item?: { type?: string; text?: string }; usage?: CodexUsage; error?: { message?: string } };
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("Codex returned an unreadable event");
    }
    if (event.type === "thread.started" && event.thread_id) onSession(event.thread_id);
    else if (event.type === "item.completed" && event.item?.type === "agent_message") finalResponse = event.item.text ?? "";
    else if (event.type === "turn.completed") {
      completed = true;
      usage = event.usage ?? null;
    } else if (event.type === "turn.failed") failure = event.error?.message ?? "turn failed";
  }
  if (failure) throw new Error(failure);
  if (!completed) throw new Error(`Codex exited with code ${code ?? "unknown"}: ${stderr.trim().slice(-2000) || "no result"}`);
  return { finalResponse, usage };
}
