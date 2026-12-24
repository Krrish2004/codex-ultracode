import assert from "node:assert/strict";
import test from "node:test";
import { runWorkflow } from "../src/runtime.js";
import type { WorkflowAgentRunner } from "../src/types.js";

const parent = "export const meta = { name: 'parent', description: 'Checks nested budget accounting' }\n";
const child = "export const meta = { name: 'child', description: 'Reports its budget' }\n";
const readBudget = `
const readBudget = () => ({
  total: budget.total,
  spent: budget.spent(),
  remaining: budget.remaining(),
})
`;
const runner: WorkflowAgentRunner = {
  async run(call, _signal, onMeta) {
    onMeta?.({ outputTokens: Number(call.prompt) });
    return "ok";
  },
};

test("nested workflows see parent spending on entry and refresh the budget after agent calls", async () => {
  const result = await runWorkflow(parent + readBudget + `
const initial = readBudget()
await agent('6')
const nested = await workflow('child')
return { initial, nested, final: readBudget() }
`, {
    runner,
    tokenBudget: 10,
    resolveWorkflow: async () => ({
      name: "child",
      script: child + readBudget + `
const entry = readBudget()
await agent('3')
return { entry, afterAgent: readBudget() }
`,
    }),
  });

  assert.deepEqual(result.result, {
    initial: { total: 10, spent: 0, remaining: 10 },
    nested: {
      entry: { total: 10, spent: 6, remaining: 4 },
      afterAgent: { total: 10, spent: 9, remaining: 1 },
    },
    final: { total: 10, spent: 9, remaining: 1 },
  });
});

test("parallel nested workflows each start with the current shared spending", async () => {
  const result = await runWorkflow(parent + `
const startChildren = () => parallel([() => workflow('child'), () => workflow('child')])
await agent('6')
const first = await startChildren()
await agent('4')
return { first, second: await startChildren() }
`, {
    runner,
    tokenBudget: 10,
    resolveWorkflow: async () => ({
      name: "child",
      script: child + readBudget + "return readBudget()",
    }),
  });

  assert.deepEqual(result.result, {
    first: [
      { total: 10, spent: 6, remaining: 4 },
      { total: 10, spent: 6, remaining: 4 },
    ],
    second: [
      { total: 10, spent: 10, remaining: 0 },
      { total: 10, spent: 10, remaining: 0 },
    ],
  });
});
