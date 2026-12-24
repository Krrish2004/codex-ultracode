import type { AgentUsage, UsagePricing } from "./types.js";

export const EMPTY_USAGE: AgentUsage = Object.freeze({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 });

/** Returns a new total. Cost stays unknown until at least one priced call contributes. */
export function addUsage(total: AgentUsage, next: AgentUsage | undefined): AgentUsage {
  if (!next) return total;
  const cost = total.costUsd === undefined && next.costUsd === undefined
    ? undefined
    : (total.costUsd ?? 0) + (next.costUsd ?? 0);
  return {
    input: total.input + next.input,
    cachedInput: total.cachedInput + next.cachedInput,
    cacheWrite: total.cacheWrite + next.cacheWrite,
    output: total.output + next.output,
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

/** `input` includes cached and cache-write tokens. Prices are USD per million tokens. */
export function priceUsage(usage: AgentUsage, pricing: UsagePricing | undefined): AgentUsage {
  if (!pricing) return usage;
  const fresh = Math.max(0, usage.input - usage.cachedInput - usage.cacheWrite);
  const cost = fresh * pricing.input + usage.cachedInput * pricing.cachedInput +
    usage.cacheWrite * (pricing.cacheWrite ?? pricing.input) + usage.output * pricing.output;
  return { ...usage, costUsd: cost / 1_000_000 };
}

export function formatUsage(usage: AgentUsage): string {
  const share = usage.input ? Math.round((usage.cachedInput / usage.input) * 100) : 0;
  const cost = usage.costUsd !== undefined ? ` · $${usage.costUsd.toFixed(4)}` : "";
  return `${usage.input} in (${share}% cached) · ${usage.output} out${cost}`;
}
