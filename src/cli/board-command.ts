import path from "node:path";
import { Board, boardPath, type BoardTask, type Finding } from "../board.js";
import { WorkflowInputError } from "../errors.js";
import { workflowDataDir } from "../paths.js";
import { parseCheckArgv } from "./check.js";
import { projectRoot } from "./ultracode.js";

export interface BoardFlags {
  cwd?: string;
  json?: boolean;
  kind?: string;
  source?: string;
  confidence?: string;
  replaces?: string;
  after?: string;
  detail?: string;
  owner?: string;
  evidence?: string;
  check?: string;
}

/** `codex-workflow board …` and `codex-workflow tasks …` */
export async function boardCommand(command: "board" | "tasks", words: string[], flags: BoardFlags): Promise<number> {
  const root = projectRoot(path.resolve(flags.cwd ?? process.cwd()));
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  const board = new Board(boardPath(workflowDataDir(), root), { cwd: root, author: "user", allowChecks: true, signal: abort.signal });
  try {
    const result = command === "board" ? boardAction(board, words, flags) : await taskAction(board, words, flags);
    const failed = result !== null && typeof result === "object" && "check" in result && "task" in result &&
      (result as { check: { passed: boolean } | null }).check?.passed === false;
    console.log(flags.json ? JSON.stringify(result, null, 2) : describe(result));
    return failed ? 1 : 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof WorkflowInputError ? 2 : 1;
  } finally {
    process.off("SIGINT", stop);
    board.close();
  }
}

function boardAction(board: Board, words: string[], flags: BoardFlags): unknown {
  if (words[0] !== "add") return board.find({ query: words.join(" "), kind: flags.kind });
  return board.record({
    text: words.slice(1).join(" "), source: flags.source, kind: flags.kind,
    ...(flags.confidence !== undefined ? { confidence: Number(flags.confidence) } : {}),
    ...(flags.replaces !== undefined ? { supersedes: Number(flags.replaces) } : {}),
  });
}

async function taskAction(board: Board, words: string[], flags: BoardFlags): Promise<unknown> {
  const [action, value] = words;
  switch (action) {
    case undefined: return board.tasks({ limit: 500 });
    case "add": return board.addTask({
      title: words.slice(1).join(" "),
      ...(flags.detail !== undefined ? { detail: flags.detail } : {}),
      ...(flags.check !== undefined ? { check: parseCheckArgv(flags.check) } : {}),
      ...(flags.after !== undefined ? { dependsOn: flags.after.split(",").map(Number) } : {}),
    });
    case "claim": return board.claim({
      ...(flags.owner !== undefined ? { owner: flags.owner } : {}), ...(value !== undefined ? { id: Number(value) } : {}),
    });
    case "complete": return board.complete({ token: value, ...(flags.evidence !== undefined ? { evidence: flags.evidence } : {}) });
    case "release": return board.release({ token: value });
    case "approve": return board.review(Number(value), true);
    case "reopen": return board.review(Number(value), false);
    default: throw new WorkflowInputError("use tasks [add|claim|complete|release|approve|reopen]");
  }
}

/** Agents write these entries. Control characters could hide or fake lines in the terminal. */
const clean = (text: string) => text.replace(/[\p{C}\s]+/gu, " ").trim();

function describe(value: unknown): string {
  if (value === null) return "No task is ready.";
  if (Array.isArray(value)) return value.length ? value.map(describe).join("\n") : "Nothing recorded yet.";
  if (typeof value === "object" && "task" in value) return describe((value as { task: BoardTask }).task);
  if (typeof value === "object" && "text" in value) {
    const item = value as Finding;
    return `#${item.id} ${item.kind} (${Math.round(item.confidence * 100)}%, ${item.createdAt.slice(0, 10)}, ${clean(item.source)})\n  ${clean(item.text)}`;
  }
  const task = value as BoardTask & { token?: string };
  const wait = task.status === "open" && !task.ready ? ` waits for ${task.dependsOn.map((id) => `#${id}`).join(", ")}` : "";
  return [
    `#${task.id} [${task.status}] ${clean(task.title)}${wait}${task.owner ? ` — ${clean(task.owner)}` : ""}`,
    task.evidence ? task.evidence.split("\n").map((line) => `  ${clean(line)}`).join("\n") : "",
    task.token ? `  token: ${task.token}` : "",
  ].filter(Boolean).join("\n");
}
