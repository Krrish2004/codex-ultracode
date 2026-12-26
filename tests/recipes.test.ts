import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runWorkflow, ScriptedAgentRunner } from "../src/index.js";
import { assertStrictScript } from "../src/strict.js";

type Reply = (label: string, prompt: string) => unknown;

/** Runs a recipe exactly as printed in the guide. */
async function recipe(title: string, args: unknown, reply: Reply) {
  const guide = await readFile("docs/authoring.md", "utf8");
  const section = guide.split("#### " + title + "\n")[1];
  assert.ok(section, "missing recipe: " + title);
  const body = /```js\n([\s\S]*?)```/.exec(section)![1]!;
  const script = `export const meta = { name: 'recipe', description: 'Guide recipe' }\n${body}`;
  assertStrictScript(script);
  const labels: string[] = [];
  const runner = new ScriptedAgentRunner((call) => {
    const label = call.options.label ?? "";
    labels.push(label);
    const answer = reply(label, call.prompt);
    if (answer instanceof Error) throw answer;
    return answer as any;
  });
  const { result } = await runWorkflow<any>(script, { runner, args, agentMaxAttempts: 1 });
  return { result, labels };
}

const claims = ["a", "b", "c", "d", "e", "f"];
const indexes = (prompt: string) => [...prompt.matchAll(/"index":(\d+)/g)].map((m) => Number(m[1]));

test("batched checks use few agents and keep unanswered claims separate from refuted ones", async () => {
  const { result, labels } = await recipe("Check claims in batches", { claims }, (_label, prompt) => {
    const ids = indexes(prompt);
    if (ids.includes(5)) return new Error("down");
    return { verdicts: ids.filter((i) => i !== 1).map((index) => ({ index, refuted: index === 0, reason: "r" })) };
  });
  assert.equal(labels.length, 2);
  assert.deepEqual(result.refuted, ["a"]);
  assert.deepEqual(result.confirmed, ["c", "d", "e"]);
  assert.deepEqual(result.unverified, ["b", "f"]);
});

test("batched checks ignore indexes from other batches and answers that contradict each other", async () => {
  const say = (index: number, refuted: boolean) => ({ index, refuted, reason: "r" });
  const { result } = await recipe("Check claims in batches", { claims }, (_label, prompt) =>
    indexes(prompt).includes(5) ? { verdicts: [say(3, true), say(99, true)] }
      : { verdicts: [say(0, true), say(0, false), say(1, false), say(1, false), say(2, false), say(3, false), say(4, false), say(5, false)] });
  assert.deepEqual(result, { confirmed: ["b", "c", "d", "e"], refuted: [], unverified: ["a", "f"] });
});

test("the skeptic panel needs a majority of the votes asked for", async () => {
  const { result, labels } = await recipe("Panel of skeptics", { claims: ["real", "false", "unknown"] }, (label, prompt) => {
    if (prompt.includes("unknown") && !label.startsWith("correctness")) return new Error("down");
    return { refuted: prompt.includes("false"), reason: "r" };
  });
  assert.equal(labels.length, 9);
  assert.deepEqual(result.map((r: any) => [r.claim, r.status]),
    [["real", "confirmed"], ["false", "refuted"], ["unknown", "unverified"]]);
});

test("the judge panel builds on the best attempt and reports when nothing was scored", async () => {
  const task = { task: "design it" };
  const answer = (judged: boolean): Reply => (label) => {
    if (label.startsWith("Judge")) return judged
      ? { scores: [0, 1, 2].map((candidate) => ({ candidate, score: candidate === 1 ? 9 : 4, keep: "idea " + candidate })) }
      : new Error("down");
    return label === "Combine" ? "final" : "attempt " + label;
  };
  const good = await recipe("Judge panel", task, answer(true));
  assert.equal(good.result.answer, "final");
  assert.equal(good.result.winner, 1);
  const bad = await recipe("Judge panel", task, answer(false));
  assert.equal(bad.result.answer, null);
  assert.equal(bad.result.attempts.length, 3);
  assert.ok(!bad.labels.includes("Combine"));
});

test("the judge panel needs most judges, counts each judge once and survives a failed final step", async () => {
  const score = (candidate: number, value: number) => ({ candidate, score: value, keep: "k" });
  const one = await recipe("Judge panel", { task: "t" }, (label) =>
    label === "Judge 1" ? { scores: [score(0, 9), score(0, 9), score(0, 9)] } : label.startsWith("Judge") ? new Error("down") : "draft");
  assert.equal(one.result.winner, null);
  const uncombined = await recipe("Judge panel", { task: "t" }, (label) =>
    label.startsWith("Judge") ? { scores: [score(0, 5), score(1, 6), score(0, 10), score(0, 10)] }
      : label === "Combine" ? new Error("down") : "draft " + label);
  assert.equal(uncombined.result.winner, 1);
  assert.match(uncombined.result.answer, /^draft/);
  assert.equal(uncombined.result.combined, false);
});

const LOOP = "Search until nothing new";
const item = (issue: string) => ({ file: "a.ts", issue });
const judge = (prompt: string, status: (index: number) => string) =>
  ({ verdicts: indexes(prompt).map((index) => ({ index, status: status(index), reason: "r" })) });

test("the search loop stops when dry, reports rejected items and never checks them twice", async () => {
  const { result, labels } = await recipe(LOOP, { task: "find bugs" }, (label, prompt) => label.startsWith("Check")
    ? judge(prompt, (index) => index === 1 ? "refuted" : "real") : { items: [item("one"), item("two")] });
  assert.equal(labels.filter((label) => label.startsWith("Check")).length, 1);
  assert.deepEqual(result, { confirmed: [item("one")], refuted: [item("two")], unverified: [], complete: true, rounds: 3 });
});

test("the search loop treats rewordings as nothing new", async () => {
  let n = 0;
  const { result } = await recipe(LOOP, { task: "find bugs" }, (label, prompt) => label.startsWith("Check")
    ? judge(prompt, (index) => label.endsWith(" 1") && index === 0 ? "real" : "duplicate") : { items: [item("wording " + n++)] });
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.complete, true);
  assert.equal(result.rounds, 3);
});

test("the search loop has a round limit and does not report failure as completion", async () => {
  let n = 0;
  const endless = await recipe(LOOP, { task: "find bugs" }, (label, prompt) => {
    if (label.startsWith("Check")) return judge(prompt, () => "real");
    if (n > 60) return new Error("runaway");
    return { items: [item("bug " + n++)] };
  });
  assert.equal(endless.result.rounds, 6);
  assert.equal(endless.result.complete, false);

  const down = await recipe(LOOP, { task: "find bugs" }, () => new Error("down"));
  assert.equal(down.result.complete, false);
  assert.equal(down.result.rounds, 2);

  const unchecked = await recipe(LOOP, { task: "find bugs" },
    (label) => label.startsWith("Check") || label.includes("tests") ? new Error("down") : { items: [item("x")] });
  assert.equal(unchecked.result.complete, false);
  assert.deepEqual(unchecked.result.unverified, [item("x")]);
});
