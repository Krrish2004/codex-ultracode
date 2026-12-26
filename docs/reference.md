# Codex Ultracode reference

See the [installation guide](installation.md) to set up the launcher, CLI, and Codex skills.
The [Ultracode guide](ultracode.md) covers interactive use, automated planning, and patch review.

## Develop from a checkout

From the repository root, install the locked dependencies and build the local CLI.

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node ./dist/cli.js demo --json
```

Node.js 22.13 or later is required, and workflow scripts execute in a [Bun](https://bun.sh) child process.
`node ./dist/cli.js` runs the current checkout. The standalone installer normally puts the installed CLI
in `~/.local/bin/` and the application under `~/.local/share/codex-dynamic-workflows/`.
The [Ultracode skill](../skills/ultracode) and [dynamic workflows skill](../skills/codex-dynamic-workflows)
are installed under the active Codex home directory.

## CLI

```text
codex-workflow demo [--tui|--json]                       Simulate five agents offline
codex-workflow ask --mode ultra -- "task"                Run a read-only parallel investigation
codex-workflow tui [runId]                              Open the terminal workflow panel
codex-workflow run <file|name> [options]                Run a workflow file or registered name
codex-workflow resume <runId> [--snapshot]              Replay a recorded run
codex-workflow save <runId> <name> [--user]              Register the script for reuse
codex-workflow pause|continue|cancel <runId>            Control an active run
codex-workflow stop-agent|restart-agent <runId> <index> Control one active agent
codex-workflow wait <runId> [--timeout SECONDS]          Wait for a detached run
codex-workflow implement [--check JSON] -- "task"       Prepare a reviewed patch
codex-workflow apply <runId>                            Apply the patch to its original clean checkout
codex-workflow list [--json]                            List registered workflows
codex-workflow serve [--port N] [--no-open]             Start the local web viewer for runs
codex-workflow validate <file> [--json]                 Validate a workflow offline
codex-workflow runs [--json]                            List recorded run history
codex-workflow show <runId> [--json]                    Show a recorded run
codex-workflow doctor                                   Check Bun, backends, configuration, and the viewer
```

Run `codex-workflow --help` for the full command list.

`run` takes a workflow file path (absolute or relative) or a bare registered name. Name lookup scans
project `.claude/workflows` and user `~/.claude/workflows`; file-like targets (`./x.js`, `x.ts`,
etc.) are treated as paths and report a file-not-found error if missing.

`resume <runId>` reruns the original script or registered name from the run's original project.
Pass `--snapshot` to use the script saved with the run. The matching completed prefix can be reused
when the journal has ordered call records. Calls at or after the first mismatch or gap run again.
Older records may reuse results by cache key. Press Ctrl-C in a foreground run to cancel the run
and preserve its partial progress. Resume inherits recorded arguments, limits, and provider
selection unless overridden. A changed provider config can affect the calls that run again.

### Run options

The [provider config](#provider-config) defines the available backends and their settings.

| Flag | Meaning |
| --- | --- |
| `--args <json\|@file.json>` | Value exposed to the script as `args` |
| `--config <path>` | Provider config file; auto-discovers `codex-workflow.config.{ts,mts,js,mjs}` when omitted |
| `--provider <name>` | Run-level default provider from the config (per-agent: `agent({provider})`) |
| `--concurrency <n>` | Max concurrent agents (explicit range 1–256, automatic default capped at 16) |
| `--budget <tokens>` | Output token budget shared across the run. Accepts values such as `500k` |
| `--max-agents <n>` | Hard cap on total `agent()` calls (default 1000) |
| `--agent-retries <n>` | Retries per agent for custom workflows (default 2) |
| `--agent-timeout <ms>` | Per-agent total-duration timeout (`0` disables; default 900000) |
| `--agent-settings <json>` | Override model and effort for the run or selected agent roles |
| `--detach` | Run `run`, `ask`, `implement`, or `resume` in the background |
| `--strict` | Reject clocks, randomness, imports, and host access in the script |
| `--tui` | Follow a run in the terminal |
| `--cwd <dir>` | Working directory for agents |
| `--bun <path>` | Path to the Bun binary |
| `--idle-timeout <ms>` | Bun child idle watchdog in milliseconds (`0` disables; default 300000) |
| `--json` | Machine-readable output to stdout (suppresses progress) |
| `--quiet` / `--no-progress` | Reduce / plainify progress output |

Custom Codex providers enable web search and network access by default. Set `webSearch` or
`networkAccess` to `false` to disable either one. The pi backend enables its full built-in tool set
(read, bash, edit, write, grep, find, and ls) plus `approve` by default. Use `tools`, `excludeTools`,
or `noTools` to narrow access. For a custom `baseUrl`, the runner generates a pi `models.json`
that describes the endpoint and reads the key from the environment variable named by
`apiKeyEnv`. Omit `apiKeyEnv` for keyless endpoints such as Ollama or vLLM. The runner then sends
a placeholder key. When a pi model turn fails, the runner detects it from the turn's stop reason.

Run history, the per-agent journal, and session links are recorded in a **global** data dir,
`~/.codex-workflow/` (override with `CODEX_WORKFLOW_HOME`), so runs from every project are shared by
one store and one viewer.

### Provider config

Custom workflows require a provider config for real agent calls. Built-in `ask` uses a bundled
read-only config by default. A provider config lets a single run route individual `agent()` calls
to different backends and models. The CLI searches the project directory and then the global data
directory for `codex-workflow.config.{ts,mts,js,mjs}`. Pass `--config <path>` to select a file
explicitly. Its default export names a set of providers. Each provider declares a backend and can
specify a model, endpoint, and credential environment variable.

The available backends are Codex (authenticated with `codex login`), Gemini CLI (with its local
authentication), and [pi](https://pi.dev) (with provider credentials or a compatible endpoint).

```ts
// codex-workflow.config.ts
export default {
  providers: {
    'codex-default': { backend: 'codex', model: 'gpt-5-codex', reasoning: 'high' },

    // A terse, offline classifier.
    'codex-fast': {
      backend: 'codex', model: 'gpt-5-codex', reasoning: 'low',
      baseInstructions: 'Answer tersely.', webSearch: false, networkAccess: false,
    },

    // Claude via the pi backend on an Anthropic-compatible endpoint.
    'claude-smart': {
      backend: 'pi',
      baseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
      api: 'anthropic-messages', model: 'claude-opus-4-8',
      models: ['claude-opus-latest'],   // extra ids that route here via agent({model})
      apiKeyEnv: 'ANTHROPIC_API_KEY',    // env var NAME — the key is never written to disk
      thinking: 'high', contextFiles: true,
    },

    'gemini-pro': { backend: 'gemini', model: 'gemini-2.5-pro', args: ['--verbosity', 'low'] },
  },
  default: 'codex-default',   // used when an agent specifies neither a provider nor a routing model
}
```

The runtime resolves a runner in this order.

1. `agent({ provider: 'claude-smart' })` selects the named provider. With an explicit provider,
   `model` can override that provider's model.
2. `agent({ model: 'gemini-2.5-pro' })` selects the provider that declares the model and passes the
   requested model to the backend. If several providers declare it, the runner uses the first
   matching default in the next two entries. If none matches, resolution fails. An undeclared
   model falls through to the defaults.
3. `--provider <name>` — the run-level default.
4. `config.default`.

A call that resolves to none of these (no provider, an unrecognized model, no `--provider`, no
`default`) is an error. The provider and model form part of each agent's journal cache key.
The available fields beyond `backend` depend on the backend.

- All backends support `model`, `models`, `agentTimeoutMs`, `baseInstructions`, and `pricing`.
- Codex also supports `reasoning`, `sandbox`, `approval`, `webSearch`, `networkAccess`, `webSearchMode`, and `mcp`.
- Gemini also supports `geminiCommand`, `yolo`, and `args`.
- pi also supports `thinking`, `tools`, `excludeTools`, `noTools`, `approve`, `contextFiles`, `piProvider`,
  `baseUrl`, `api`, `apiKeyEnv`, `piCommand`, `args`

`args` is a raw passthrough of extra gemini/pi CLI flags. A pi provider's credentials come from
`apiKeyEnv` (an env var name read at run time); the key is never written to the config, the run
record, or the generated `models.json`.

### Examples from the checkout

Run these from the repository root after building the CLI.

```bash
# Validate, then run a bundled example without spending tokens (the fake agent needs no config):
node ./dist/cli.js validate examples/hello.js
CODEX_WORKFLOW_FAKE_AGENT=1 node ./dist/cli.js run examples/hello.js --args '{"name":"Ada"}'

# Real run against the bundled example config (routes to its `default` provider):
node ./dist/cli.js run examples/hello.js --config examples/codex-workflow.config.ts \
  --args '{"name":"Ada"}' --json | jq .result

# Pick a specific provider from the config as the run default, or route per-agent in the script
# with agent({ provider: 'gemini-pro' }) / agent({ model: 'gemini-2.5-pro' }):
node ./dist/cli.js run examples/hello.js --config examples/codex-workflow.config.ts --provider gemini-pro
```

`examples/nested-demo.js` demonstrates the `workflow()` nesting primitive (nesting by path; registered
names work when the target workflow is in a discovered workflow directory).

### Sample workflows

Pass the path to a sample script with `node ./dist/cli.js run examples/<file>`.

- [`hello.js`](../examples/hello.js) — minimal `agent()` + `parallel()` demo.
- [`nested-demo.js`](../examples/nested-demo.js) — `workflow()` nesting by path (`workflow('examples/hello.js', …)`); run from the repo root.
- [`complex-chain.js`](../examples/complex-chain.js), [`live-check.js`](../examples/live-check.js) — small original demos.
- [`deep-research.js`](../examples/deep-research.js) — Claude Code's built-in `deep-research` workflow (fan-out → fetch → 3-vote
  verify → synthesize); runnable here as-is.
- [`code-review.js`](../examples/code-review.js) — Claude Code's built-in hidden `code-review` workflow. **Reference only**: it was
  extracted from the compiled client with unresolved `${…}` template placeholders, so it does not
  parse/run; it's included to document the find → verify → synthesize architecture.

## Viewer

A local web viewer visualizes each run and its agent sessions.

- **Pipeline flow graph** — phases wired together; click one to expand a fan of its agent nodes.
- **Per-step progress** — agents appear as "running" placeholders the moment they start (phase badges
  show `done/total`), then flip to ✓ / ✕ as they finish.
- **Per-agent detail** — drill into any agent to see its prompt and structured result; Codex-backed
  runs also link the complete rollout with messages, reasoning, web searches, tool calls, and usage.
- **Input & Result** — the workflow's `args` and final return value, rendered top and bottom.
- **Live** — the page streams updates over SSE (logs, phase progress, status) with no refresh.

`run` **auto-starts a viewer in-process on a random port** (unless `--tui`, `--json`, or `--no-web`)
and prints its URL, so you can watch that run live. The server lives for the duration of the run.
In a terminal it then **stays up until you press Ctrl-C** so you can inspect the result, and exits
immediately when the output is piped/scripted. Each `run` is its own ephemeral server — there is no
shared resident daemon.

To browse all past runs, start the standalone viewer. Press Ctrl-C to stop it.

```bash
codex-workflow serve            # opens http://127.0.0.1:4173 (or --port N)
```

## Workflow API

Write a TypeScript or JavaScript file with a literal `meta` object as its first statement.
The runtime provides the workflow functions and supports top-level `await`.
See the [authoring guide](authoring.md) for the complete API and examples.

```js
export const meta = {
  name: 'review-changes',
  description: 'Review the diff from two perspectives and verify the findings.',
}

phase('Review')
const findings = await parallel([
  () => agent('Review the current diff for correctness issues.', { label: 'Correctness' }),
  () => agent('Review the current diff for missing regression coverage.', { label: 'Tests' }),
])

const reports = findings.filter(Boolean)
if (reports.length === 0) return { report: null }

phase('Verify')
const report = await agent('Verify these findings against the diff:\n' + reports.join('\n'), {
  label: 'Verification',
})
return { report }
```

- `agent(prompt, opts?)` — spawn one subagent. Options: `label`, `phase`, `schema` (JSON Schema →
  validated structured output), `provider`, `model`, `agentType`, `isolation: 'worktree'` (runs in a
  fresh detached git worktree). `provider` selects a configured provider and `model` routes to the
  provider declaring that model id (see [Provider config](#provider-config)); a `model` no provider
  declares is ignored (the call falls through to `--provider`/`config.default`), so Claude workflows with
  hard-coded model names stay portable. `agentType` is injected into the
  subagent prompt as a role directive — the model adopts that role — but the backends do not load
  Claude's built-in agent definitions or per-agent tool bundles. Without a schema it returns the final
  text; with a schema it returns the validated object. Neither Gemini CLI nor pi receives a native JSON
  schema, so schema correctness is enforced by the workflow runtime and failed validation is retried
  like any other agent failure.
- `parallel(thunks)` — run `() => …` thunks concurrently; an ordinary thunk failure resolves to `null`. Fatal run errors propagate.
- `pipeline(items, stage1, stage2, …)` — run each item through all stages independently (no barrier);
  stages receive `(prevResult, originalItem, index)`. An ordinary stage failure drops the item to
  `null`. Fatal run errors propagate.
- `workflow(ref, args?)` — run another workflow inline (one level deep), sharing this run's
  concurrency limiter, agent-count cap, token budget, journal, and abort signal. `ref` is a path to a
  workflow file or registered name — a path-like string (`'./other.js'`) or `{ scriptPath }`, resolved
  relative to the run `cwd`, or a bare name resolved from the workflow registry.
- `context(spec)` prepares shared context for agents from project files. See the [context options](authoring.md).
- `phase(title)`, `log(message)`, `args`, `budget` (`total`, `spent()`, `remaining()` — shared across
  the root and nested workflows).

### Script execution and replay

The runner executes unrestricted TypeScript and JavaScript under Bun. Scripts can import modules
and use the filesystem. Replay reruns the script, and a saved script snapshot preserves source only. Agent reuse depends on the journal and the
order of dispatch. Time-dependent logic, external state and other side effects can differ on replay.

Codex structured output also requires stricter JSON Schema than Claude. The Codex runner sends a
strict copy to Codex while preserving the original schema for runtime validation; optional fields are
represented as nullable in the strict copy and stripped back out before loose-schema validation.

## Library use

The CLI is built on a small library you can embed:

```ts
import {
  CodexSdkAgentRunner,
  GeminiCliAgentRunner,
  PiCliAgentRunner,
  WorkflowController,
} from "codex-dynamic-workflows";

const controller = new WorkflowController({
  runner: new CodexSdkAgentRunner({ cwd: process.cwd() }),
  concurrency: 8,
});

const geminiController = new WorkflowController({
  runner: new GeminiCliAgentRunner({ cwd: process.cwd(), model: "gemini-3.5-flash" }),
});

// pi against a custom OpenAI-compatible endpoint. `agentDir` hosts the generated models.json;
// `sessionDir` is where pi writes session JSONL (point the viewer at the same path).
const piController = new WorkflowController({
  runner: new PiCliAgentRunner({
    cwd: process.cwd(),
    baseUrl: "https://api.deepseek.com",
    apiKey: process.env.DEEPSEEK_API_KEY,
    model: "deepseek-v4-flash",
    agentDir: "/tmp/pi-home",
    sessionDir: "/tmp/pi-sessions",
  }),
});

const output = await controller.run({ scriptPath: "examples/deep-research.js", args: "What changed?" });
// or inline: controller.run({ script, args })
// background: controller.launch() -> taskId, controller.wait(taskId), controller.cancel(taskId)
```

`runWorkflow`, `runWorkflowTool`, `FileWorkflowJournal`, `FileRunStore`, and `ScriptedAgentRunner` are
also exported. `WorkflowRegistry` / `buildWorkflowResolver` remain available for embedders who want
custom name-based discovery.

## Architecture

```text
codex-workflow run
  -> WorkflowController
       -> runWorkflowTool() (blocking) / WorkflowTaskManager (async launch/wait/cancel)
       -> resolve script | name | scriptPath, parseWorkflowScript()
       -> runWorkflow()
            -> shared RunContext: concurrency limiter, agent-count cap, token budget, journal, abort
            -> Bun child process executes the open TS/JS body
            -> JSONL IPC routes agent()/workflow()/phase()/log() back to the parent
                 -> CodexSdkAgentRunner  (real Codex threads)
                 -> GeminiCliAgentRunner (real Gemini CLI processes)
                 -> PiCliAgentRunner     (real pi processes; OpenAI/Anthropic-compatible via a provider's baseUrl)
                 -> ScriptedAgentRunner  (deterministic tests)
       -> FileRunStore records run history -> `runs` / `show`
```

## Verify

```bash
npm test                  # build + unit suite (scripted runner; no tokens)
npm run typecheck          # check CLI, tests, and viewer types
npm run test:deepresearch  # runs the real Claude deep-research workflow against a stubbed runner
```

The live Codex, Gemini, and pi paths are gated to avoid spending tokens / external service calls:

```bash
RUN_CODEX_SDK_LIVE=1 npm test
RUN_GEMINI_CLI_LIVE=1 npm test
# pi: set PI_CLI_MODEL/PI_CLI_PROVIDER, or PI_CLI_BASE_URL + PI_CLI_API_KEY for a custom endpoint.
RUN_PI_CLI_LIVE=1 PI_CLI_BASE_URL=https://api.deepseek.com PI_CLI_API_KEY=sk-... PI_CLI_MODEL=deepseek-v4-flash npm test
```

`test:deepresearch` runs the vendored `deep-research` workflow (`examples/deep-research.js`) against a
stubbed runner. (Override the path with `DEEP_RESEARCH_WORKFLOW_PATH`.)

## Codex integration

Register the local server with `codex mcp add codex-workflow -- codex-workflow mcp` after installing the CLI.
See [MCP permissions and controls](ultracode.md#use-it-over-mcp).
