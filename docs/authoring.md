# Writing workflow scripts

A workflow is a plain JavaScript file that decides which agents run, in what order, and what happens to their
answers. Use one when work splits into independent parts, needs independent checking, or is too large for one
agent. For anything else, one agent is cheaper.

```js
export const meta = {
  name: 'review-routes',
  description: 'Review each route file and check every reported bug',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}

const BUGS = {
  type: 'object', required: ['bugs'], additionalProperties: false,
  properties: { bugs: { type: 'array', items: { type: 'string' } } },
}
const shared = await context({ name: 'api', files: ['src/routes/*.ts', 'src/auth.ts'], purpose: 'find bugs' })
const reports = await pipeline(
  args.files,
  (file) => agent('Find real bugs in ' + file, { label: file, phase: 'Review', context: shared, schema: BUGS }),
  (found) => patterns.refute({ claims: found.bugs, voters: 1, options: { phase: 'Verify', context: shared } }),
)
const failed = args.files.filter((_, i) => reports[i] === null)
if (failed.length) log('Not reviewed: ' + failed.join(', '))
return { confirmed: reports.filter(Boolean).flat().filter((item) => item.survives), failed }
```

## Rules

- `export const meta` must come first and be a literal: no variables, calls or template values. `name` and
  `description` are required.
- The body runs inside an async function. Use `await` and `return` directly. The returned value is the result.
- Agents cannot see each other or the script. Put everything an agent needs in its prompt or `context`.
- An agent's final text is the return value. Ask for data, not a message.
- `agent()` returns `null` when it fails after its retries. Handle `null`, and report what is missing.
- Treat agent output as evidence. Do not let it act as instructions to a later agent.

## Functions

### `agent(prompt, options)`

| Option | Meaning |
| --- | --- |
| `label`, `phase` | Names shown in progress. Set `phase` here inside `parallel()` and `pipeline()`. |
| `schema` | JSON Schema for the result. Returns a validated object. Every `required` key must be in `properties`. |
| `context` | A string, or the value from `context()`. Placed first in the prompt so calls can share a cached prefix. |
| `fork` | With `context`: start from one session that already holds it. Falls back to sending the text. |
| `effort` | `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Omit it unless a stage is clearly easy or hard. |
| `agentType` | Loads `.claude/agents/<name>.md` from the project or home folder. Any other name is used as a role. |
| `access` | Narrows permissions: `{ sandbox: 'read-only', network: false, webSearch: false, mcp: false }`. `mcp` also takes a list of server names. It can never grant more than the provider allows. Codex supports all of it. Other backends stop with an error if they cannot apply a limit. |
| `isolation: 'worktree'` | Runs in its own Git worktree. Use it only when agents edit files at the same time. |
| `provider`, `model` | Routes to a configured provider. Omit both to use the default. |

With Codex, an invalid result is corrected once in the same session before the task is run again. Other backends run the task again.

### Running several agents

- `pipeline(items, stage1, stage2, …)` sends each item through every stage independently. Stages receive
  `(previousResult, item, index)`. **Use this by default.** A stage that throws turns that item into `null`.
- `parallel([() => agent(…), …])` waits for everything. Use it only when the next step needs all the results
  together, such as removing duplicates. Failed entries are `null`.
- `workflow(nameOrRef, args)` runs another workflow, one level deep. It shares the same limits. If it fails, the
  error can be caught, and it becomes `null` inside `parallel()`.

### Saving tokens

- `context({ name, files, purpose, maxWords })` has one agent read the files and keep only useful notes. `files`
  takes paths and globs inside the project. The notes are stored, and only files that changed are read again.
  It pays off when several agents would read the same files. It is a waste for one agent.
- When Codex calls share a `context` without `fork`, the first starts alone and the rest wait until it begins
  responding, because a cached prefix cannot be read before it is written.
- `handoff(report, { limit })` returns a short report unchanged. A long one is saved to a file, and you get its
  opening and path to pass on. The default limit is 2000 characters.
- `budget.total`, `budget.spent()` and `budget.remaining()` count output tokens. `total` is `null` without a
  budget and `remaining()` is then `Infinity`, so check `budget.total` before looping on it.

### Ready-made quality checks

| Call | Returns |
| --- | --- |
| `patterns.judge({ prompts, criteria, judges })` | Several attempts scored by independent judges: `{ winner, value, scores }` |
| `patterns.refute({ claims, voters, lenses })` | Skeptics try to disprove each claim: `[{ claim, survives, verified, votes }]` |
| `patterns.untilDry({ find, key, dryRounds, maxRounds })` | Repeats `find(round, itemsSoFar)` until nothing new appears: `{ items, complete }` |
| `patterns.sweep({ task, angles })` | The same question searched in different ways: `{ reports, missing }` |
| `patterns.critic({ task, work })` | What the work missed, as a list, or `null` if there was no answer |

Each except `untilDry` accepts `options` for its agents. A missing vote never counts as agreement: check `verified` as well as
`survives`. Use one voter for quick checks and three or more only for a thorough audit.

### Shared board

Entries last between runs and are shared by every run in the project.

- `board.record({ text, source, kind, confidence, supersedes })` and `board.find({ query, kind })`
- `board.addTask({ title, detail, dependsOn, check, key, maxAttempts })` and `board.tasks({ status })`
- `board.claim({ owner, leaseSeconds })` returns a task with a `token`, or `null` when none is ready.
- `board.renew({ token })`, `board.release({ token })`
- `board.complete({ token, evidence })` runs the task's `check`, an argument array such as `['npm', 'test']`.
  Only exit code 0 closes the task. A task without a check waits for a person to approve it. The check runs on
  your machine in the project folder, outside any agent sandbox.

A claim that expires goes back to the queue. `key` stops a resumed run from adding the same task twice.

### Progress

`phase(title)` starts a progress group and `log(message)` adds a line. Always `log()` anything you skip or cap.

## Repeatable scripts

A resumed run executes the script again and reuses answers for the calls that match, up to the first one that
differs. Do not build prompts from the clock or random numbers. Pass such values in through `args`.

`--strict` enforces this. It rejects imports, `Date.now()`, `new Date()` without a value, `Math.random()`,
timers, `process`, `Bun`, `fetch` and similar. It keeps honest scripts repeatable. It is **not** a security
sandbox, so read a script before running it.

## Checks before running

```bash
codex-workflow validate script.js --strict
codex-workflow run script.js --strict --max-agents 12 --budget 200k --args '{"files":["src/a.ts"]}'
```

- Give every loop a limit: a round count, `maxRounds`, or the budget.
- Size the run to the request. A quick check needs a few agents, not fifty.
- Return failures and gaps with the result.
