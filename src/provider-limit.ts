import type { WorkflowAgentCall, WorkflowAgentRunner } from "./types.js";

interface ProviderLimit {
  kind: "providerRateLimit" | "providerQuota";
  retryAfterMs: number;
  retryable: boolean;
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function retryDelay(value: unknown): number {
  if (value == null) return 0;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.ceil(Number(text) * 1000);
  const time = Date.parse(text);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : Infinity;
}

/** SDKs may raise a structured error, while CLI transports often preserve only its message. */
export function providerLimit(error: unknown): ProviderLimit | undefined {
  const outer = fields(error);
  const cause = fields(outer.cause);
  const detail = fields(outer.error ?? cause.error);
  const code = String(detail.code ?? cause.code ?? outer.code ?? detail.type ?? cause.type ?? outer.type ?? "").toLowerCase();
  const status = outer.status ?? outer.statusCode ?? cause.status ?? cause.statusCode ?? detail.status;
  const message = typeof error === "string" ? error : String(outer.message ?? detail.message ?? "");
  const quota = /^(insufficient_quota|usage_limit_reached|billing_hard_limit_reached|quota_exceeded)$/.test(code) ||
    /\b(insufficient[_ ]quota|usage[_ ]limit(?:_reached)?|exceeded your current quota|quota (?:exceeded|exhausted)|out of credits)\b/i.test(message);
  if (!quota && Number(status) !== 429 && !/^(rate_limit_exceeded|rate_limit_error|too_many_requests)$/.test(code) &&
      !/\b(rate[ _-]limit(?:ed|ing|s)?|rate_limit_exceeded|too many requests|(?:http(?:\/\d(?:\.\d)?)?|status)[: ]+429)\b/i.test(message)) return;
  const headers = outer.headers ?? cause.headers;
  const header = (name: string) => headers instanceof Headers ? headers.get(name) : fields(headers)[name];
  const milliseconds = outer.retryAfterMs ?? cause.retryAfterMs ?? header("retry-after-ms");
  const seconds = outer.retryAfter ?? cause.retryAfter ?? header("retry-after") ?? fields(headers)["Retry-After"];
  const hint = /(?:try again in|retry after)\s+(\d+(?:\.\d+)?)\s*(ms|seconds?|s|minutes?|m|hours?|h)\b/i.exec(message);
  const unit = hint?.[2]?.toLowerCase();
  const multiplier = unit === "ms" ? 1 : unit?.startsWith("s") ? 1000 : Infinity;
  const hintedMs = hint ? Number(hint[1]) * multiplier : 0;
  const retryAfterMs = milliseconds != null ? Number(milliseconds) : seconds != null ? retryDelay(seconds) : hintedMs;
  return {
    kind: quota ? "providerQuota" : "providerRateLimit",
    retryAfterMs,
    retryable: !quota && retryAfterMs >= 0 && retryAfterMs <= 5000 &&
      outer.retryable !== false && cause.retryable !== false && detail.retryable !== false && header("x-should-retry") !== "false",
  };
}

/** Only the runner knows the effective provider restrictions. Never infer them from a model name. */
export function canRetryProviderLimit(runner: WorkflowAgentRunner, call: WorkflowAgentCall): boolean {
  return !call.options.fork && call.options.isolation !== "worktree" &&
    "canRetryRateLimit" in runner && typeof runner.canRetryRateLimit === "function" && runner.canRetryRateLimit(call) === true;
}
