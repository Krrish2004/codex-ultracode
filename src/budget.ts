import { WorkflowInputError } from "./errors.js";

const UNITS: Record<string, number> = { "": 1, k: 1_000, m: 1_000_000 };

/** Accepts `500000`, `500k`, `+500k` or `1.5m`. */
export function parseTokenBudget(raw: string): number {
  const match = /^\+?(\d+(?:\.\d+)?)([km]?)$/i.exec(raw.trim());
  const value = match ? Math.round(Number(match[1]) * UNITS[match[2]!.toLowerCase()]!) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new WorkflowInputError(`--budget must be > 0, given as tokens such as 500000, 500k or 1.5m, got "${raw}"`);
  }
  return value;
}

/**
 * Takes a budget such as `+500k` from the start or end of a task. The plus sign and unit are both required,
 * and other positions are ignored, so ordinary text such as "+5k users signed up" in mid-sentence is untouched.
 */
export function extractTokenBudget(task: string): { task: string; budget?: string } {
  const match = /^\s*(\+\d+(?:\.\d+)?[km])(?=\s*$|[\s,.:;]+)|(?:^|\s)(\+\d+(?:\.\d+)?[km])[.!]?\s*$/i.exec(task);
  const budget = match?.[1] ?? match?.[2];
  if (!match || !budget) return { task };
  const rest = (task.slice(0, match.index) + task.slice(match.index + match[0].length)).replace(/^[\s,.:;]+/, "").trim();
  return { task: rest, budget: budget.slice(1) };
}
