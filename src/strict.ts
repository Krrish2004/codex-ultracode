import ts from "typescript";
import { WorkflowInputError } from "./errors.js";

const HOST_NAMES = new Set([
  "Bun", "process", "require", "module", "exports", "globalThis", "global", "window", "self", "eval", "Function",
  "fetch", "WebSocket", "XMLHttpRequest", "Worker", "performance", "crypto", "setTimeout", "setInterval", "setImmediate",
  "Temporal", "Intl", "AbortSignal", "Reflect",
  // Names used by the generated runner.
  "send", "finish", "request", "pendingRequests", "nextRequestId", "sharedSpent", "tokenBudget", "IPC_PREFIX", "stdinBuffer",
]);
const HOST_PROPERTIES = new Set(["constructor", "__proto__"]);

/**
 * Rejects scripts that read clocks, randomness, files, the network or the host, so a replay makes the same
 * calls. This keeps honest scripts reproducible. It is not a security sandbox.
 */
export function assertStrictScript(script: string): void {
  const source = ts.createSourceFile("workflow.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fail = (node: ts.Node, what: string): never => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    throw new WorkflowInputError(`strict mode does not allow ${what} (line ${line + 1})`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) fail(node, "imports");
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) fail(node, "imports");
    if (ts.isMetaProperty(node)) fail(node, "import.meta");
    if (ts.isPropertyAccessExpression(node)) {
      const owner = ts.isIdentifier(node.expression) ? node.expression.text : "";
      const call = `${owner}.${node.name.text}`;
      if (call === "Date.now" || call === "Math.random") fail(node, `${call}()`);
      if (HOST_PROPERTIES.has(node.name.text)) fail(node, `.${node.name.text}`);
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
        HOST_PROPERTIES.has(node.argumentExpression.text)) fail(node, `["${node.argumentExpression.text}"]`);
    if (ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && HOST_PROPERTIES.has(key.text)) fail(node, key.text);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date" && !node.arguments?.length) {
      fail(node, "new Date() without a value");
    }
    if (ts.isIdentifier(node) && !isPropertyName(node) && (HOST_NAMES.has(node.text) || node.text.startsWith("__"))) {
      fail(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function isPropertyName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isPropertySignature(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node);
}

/** Child-side replacements that also catch computed access such as `Date["now"]()`. */
export const STRICT_GLOBALS_SOURCE = `
const __strictError = (what) => { throw new Error("strict mode does not allow " + what); };
const __strictMath = Object.freeze(Object.defineProperties({}, {
  ...Object.getOwnPropertyDescriptors(Math),
  random: { value: () => __strictError("Math.random()"), enumerable: true },
}));
class __StrictDate extends Date {
  constructor(...values) { if (!values.length) __strictError("new Date() without a value"); super(...values); }
  static now() { return __strictError("Date.now()"); }
}
`;
