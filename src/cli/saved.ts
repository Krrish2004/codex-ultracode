import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { defaultWorkflowDirs } from "../controller.js";
import { WorkflowInputError } from "../errors.js";
import { parseWorkflowScript } from "../parser.js";
import { runsDir } from "../paths.js";

const SCRIPT_EXTENSION = /\.(m?[jt]s)$/;

/** `codex-workflow save <runId> <name>` */
export async function saveCommand(
  runId: string | undefined,
  name: string | undefined,
  flags: { cwd?: string; json?: boolean; user?: boolean },
): Promise<number> {
  if (!isSafeBasename(runId)) {
    process.stderr.write("error: `save` requires a safe run ID\n");
    return 2;
  }
  if (!isSafeBasename(name) || SCRIPT_EXTENSION.test(name)) {
    process.stderr.write("error: `save` requires a bare workflow name without a script extension\n");
    return 2;
  }

  try {
    const snapshot = await readSnapshot(runId);
    const script = renameWorkflow(snapshot, name);
    const cwd = path.resolve(flags.cwd ?? process.cwd());
    const source = flags.user ? "user" : "project";
    const directory = defaultWorkflowDirs(cwd).find((entry) => entry.source === source);
    if (!directory) throw new WorkflowInputError(`Missing ${source} workflow directory configuration`);

    await createPlainDirectory(path.dirname(directory.dir));
    await createPlainDirectory(directory.dir);
    const destination = path.join(directory.dir, `${name}.js`);
    await publishScript(directory.dir, destination, name, script);
    if (flags.json) process.stdout.write(`${JSON.stringify({ runId, name, path: destination, source }, null, 2)}\n`);
    else process.stdout.write(`Saved workflow ${name} to ${destination}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 1;
  }
}

function isSafeBasename(value: string | undefined): value is string {
  return !!value && /^[A-Za-z0-9_]/.test(value) && !/[^A-Za-z0-9_.-]/.test(value) && !value.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

export async function readSnapshot(runId: string): Promise<string> {
  if (!isSafeBasename(runId)) throw new WorkflowInputError("Invalid workflow run ID");
  const dir = runsDir();
  const filePath = path.join(dir, `${runId}.workflow.js`);
  try {
    await requirePlainDirectory(dir);
    if (!(await lstat(filePath)).isFile()) throw new WorkflowInputError("Snapshot must be a regular file");
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new WorkflowInputError("Snapshot must be a regular file");
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkflowInputError(`No persisted script for run ${runId}`);
    }
    throw error;
  }
}

function renameWorkflow(script: string, name: string): string {
  if (parseWorkflowScript(script).meta.name === name) return script;
  const sourceFile = ts.createSourceFile("workflow.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const statement = sourceFile.statements[0];
  const initializer = statement && ts.isVariableStatement(statement)
    ? statement.declarationList.declarations[0]?.initializer
    : undefined;
  const meta = initializer && unwrapExpression(initializer);
  if (!meta || !ts.isObjectLiteralExpression(meta)) throw new WorkflowInputError("meta must be an object literal");

  // The parser uses the last assignment when a key is repeated.
  let value: ts.Expression | undefined;
  for (const property of meta.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key = property.name;
    if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === "name") {
      value = unwrapExpression(property.initializer);
    }
  }
  if (!value) throw new WorkflowInputError("meta.name must be a string literal");

  const saved = script.slice(0, value.getStart(sourceFile)) + JSON.stringify(name) + script.slice(value.end);
  if (parseWorkflowScript(saved).meta.name !== name) throw new WorkflowInputError("Could not rename workflow metadata");
  return saved;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

async function requirePlainDirectory(dir: string): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) throw new WorkflowInputError(`Expected a regular directory at ${dir}`);
}

async function createPlainDirectory(dir: string): Promise<void> {
  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await requirePlainDirectory(dir);
}

async function publishScript(dir: string, destination: string, name: string, script: string): Promise<void> {
  const stagingDir = await mkdtemp(path.join(dir, ".save-"));
  try {
    const staged = path.join(stagingDir, "workflow.js");
    await writeFile(staged, script, { encoding: "utf8", mode: 0o600 });
    await ensureNameAvailable(dir, name);
    // A hard link publishes the fully written file and fails if the destination exists.
    await link(staged, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new WorkflowInputError(`Workflow already exists at ${destination}`);
    }
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

async function ensureNameAvailable(dir: string, name: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!SCRIPT_EXTENSION.test(entry.name)) continue;
    const candidate = path.join(dir, entry.name);
    if (path.basename(entry.name, path.extname(entry.name)) === name) {
      throw new WorkflowInputError(`Workflow already exists at ${candidate}`);
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && await readWorkflowName(candidate) === name) {
      throw new WorkflowInputError(`Workflow "${name}" already exists at ${candidate}`);
    }
  }
}

async function readWorkflowName(candidate: string): Promise<string | undefined> {
  try {
    const handle = await open(candidate, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return;
      return parseWorkflowScript(await handle.readFile("utf8")).meta.name;
    } finally {
      await handle.close();
    }
  } catch {
    // The registry ignores unreadable and invalid candidates when resolving metadata names.
    return undefined;
  }
}
