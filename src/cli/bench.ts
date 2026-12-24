import { randomInt } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runWorkflow } from "../runtime.js";
import type { AgentUsage, WorkflowAgentRunner, WorkflowRunnerResolver } from "../types.js";
import { formatUsage } from "../usage.js";
import type { RunFlags } from "./commands.js";

export type BenchMode = "fresh" | "pack" | "fork";
export const BENCH_MODES: readonly BenchMode[] = ["fresh", "pack", "fork"];
const FILE_COUNT = 6;

export interface BenchRow {
  mode: BenchMode;
  round: number;
  correct: number;
  total: number;
  seconds: number;
  calls: number;
  usage: AgentUsage;
}

interface Case { question: string; value: number; limit: number }

const SCRIPT = `export const meta = { name: 'bench', description: 'Compare ways to share project context.' }
const shared = args.mode === 'fresh' ? null : await context({ name: 'project', files: ['*.mjs'],
  purpose: 'answer exact questions about what each module computes and its constants' })
return parallel(args.questions.map((question, i) => () => agent(
  (shared ? '' : 'Read these files first: ' + args.files.join(', ') + '\\n') + question, {
    label: 'Question ' + (i + 1),
    schema: { type: 'object', required: ['value', 'limit'], additionalProperties: false,
      properties: { value: { type: 'number' }, limit: { type: 'number' } } },
    ...(shared ? { context: shared, fork: args.mode === 'fork' } : {}),
  })))`;

/** Fresh random constants each time, so no answer or prompt can come from an earlier mode's cache. */
export async function writeBenchProject(dir: string): Promise<{ files: string[]; cases: Case[] }> {
  const modules = Array.from({ length: FILE_COUNT }, (_, i) => ({ file: `module${i + 1}.mjs`, a: randomInt(11, 99), b: randomInt(100, 999), limit: randomInt(1000, 9999) }));
  await Promise.all(modules.map(({ file, a, b, limit }, i) => writeFile(path.join(dir, file), [
    `export const LIMIT = ${limit};`,
    `/** Scores one input. */\nexport function score(x) {\n  return x * ${a} + ${b};\n}`,
    ...Array.from({ length: 40 }, (_, n) => `/** Formats row ${n} for report ${i + 1}. */\nexport function row${n}(value) {\n  return "r${n}:" + String(value).padStart(${n + 2}, "0");\n}`),
  ].join("\n\n") + "\n")));
  return {
    files: modules.map(({ file }) => file),
    cases: modules.map((module, i) => {
      const next = modules[(i + 1) % modules.length]!;
      return {
        question: `Return value = score(7) from ${module.file} and limit = LIMIT from ${next.file}. Work it out without running code.`,
        value: 7 * module.a + module.b, limit: next.limit,
      };
    }),
  };
}

export async function runBench(
  runnerAt: (cwd: string) => WorkflowAgentRunner | WorkflowRunnerResolver | Promise<WorkflowAgentRunner | WorkflowRunnerResolver>,
  options: { rounds?: number; signal?: AbortSignal; onRow?: (row: BenchRow) => void } = {},
): Promise<BenchRow[]> {
  const rows: BenchRow[] = [];
  for (let round = 0; round < (options.rounds ?? 1); round++) {
    // The backend's own prompt warms up as runs go on, so rotate which mode goes first.
    for (let i = 0; i < BENCH_MODES.length; i++) {
      const mode = BENCH_MODES[(i + round) % BENCH_MODES.length]!;
      const dir = await mkdtemp(path.join(os.tmpdir(), "codex-workflow-bench-"));
      try {
        const { files, cases } = await writeBenchProject(dir);
        const run = await runWorkflow<({ value: number; limit: number } | null)[]>(SCRIPT, {
          args: { mode, files, questions: cases.map((item) => item.question) },
          runner: await runnerAt(dir), cwd: dir, concurrency: 3, ...(options.signal ? { signal: options.signal } : {}),
        });
        const row: BenchRow = {
          mode, round: round + 1, total: cases.length, seconds: run.durationMs / 1000, calls: run.agentCount, usage: run.usage,
          correct: cases.filter((item, n) => run.result[n]?.value === item.value && run.result[n]?.limit === item.limit).length,
        };
        rows.push(row);
        options.onRow?.(row);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
  return rows;
}

/** `codex-workflow bench [--rounds N]` */
export async function benchCommand(flags: RunFlags & { rounds?: string }): Promise<number> {
  const rounds = Number(flags.rounds ?? 1);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10) {
    console.error("bench accepts --rounds from 1 to 10.");
    return 2;
  }
  const { readOnlyRunner } = await import("./commands.js");
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.stderr.write(`Making about ${rounds * (FILE_COUNT * 3 + 3)} real agent calls. They count toward your usage.\n`);
  try {
    const rows = await runBench((cwd) => readOnlyRunner(cwd, flags), {
      rounds, signal: abort.signal,
      onRow: (row) => process.stderr.write(`${row.mode.padEnd(5)} ${row.correct}/${row.total} correct · ${row.seconds.toFixed(0)}s · ${row.calls} calls · ${formatUsage(row.usage)}\n`),
    });
    if (flags.json) console.log(JSON.stringify(rows, null, 2));
    else console.log(`${rounds === 1 ? "One round is a small sample. Use --rounds 3 or more before choosing a mode.\n" : ""}Compare uncached input, output and correctness, not the cached share alone.`);
    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.off("SIGINT", stop);
  }
}
