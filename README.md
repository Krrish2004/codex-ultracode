# Codex Ultracode

Run **Claude Code-style dynamic workflows** from the command line, backed by **OpenAI Codex**,
**Gemini CLI**, or **pi** (the pi-coding-agent harness, which also reaches any OpenAI/Anthropic-
compatible endpoint) — with a **live visual run viewer** that shows the whole pipeline, every step's
progress, and the complete agent result behind each step.

A workflow is an open TypeScript/JavaScript script with a `meta` block and top-level `await`. The
orchestration primitives — `agent()`, `parallel()`, `pipeline()`, `workflow()`, `phase()`, `log()`,
`args`, `budget` — are injected by the runtime. Each `agent()` call runs as an independent backend
session — a Codex thread, a fresh Gemini CLI process, or a fresh pi process — chosen by a
[**provider config**](#provider-config): a single run can route different calls to different
backends/models. The script body itself executes unrestricted under **Bun**.

```bash
codex-workflow run examples/deep-research.js --config examples/codex-workflow.config.ts \
  --args '"what changed in the API?"'   # auto-starts the viewer
```

The CLI binary is named `codex-workflow`.

## Use Ultracode

Launch with `codex-ultra --effort ultracode` to enable parallel planning for one session.
Use **F10** to switch the session, **F7** to set the project default and **F6** to see live runs.
In the panel, **a** follows active agents, **[** and **]** move between phases, and **F9**
changes the planning guideline in the question editor.

Start a new session with `codex-ultra`. At an empty Codex prompt, type `/ultracode` and press
**Space** to insert `$ultracode`, then type your task and press **Enter**. In a regular Codex chat
or a session you already have open, type `$ultracode` followed by your task to invoke the same
user-level skill directly.
For a one-off terminal question, use `codex-workflow ask --mode ultra`. The CLI default for
Ultracode questions is six read-only agent calls. Use `--design` for design or decision work,
`--size` for advisory sizing, and `--max-agents` to set a hard cap.

```bash
"$HOME/.local/bin/codex-workflow" ask --mode ultra --json -- "What handles retries in this project?"
"$HOME/.local/bin/codex-workflow" demo --json
```

The demo simulates five agents offline. Real calls use your Codex login and count toward your usage.

- `codex-workflow tui [runId]` opens the terminal dashboard. Use `--tui` with `run`, `resume`,
  `ask`, or `demo` for an interactive run and `--json` for machine-readable output.
- `codex-ultra` starts Codex in a private tmux session. **F6** opens the project workflow panel
  and **F7** toggles the saved project preference. In the panel, press **n** to ask a read-only
  question, **Tab** to switch the question's role, and **F8** in the Ultracode question editor
  to set the agent call limit. **?** opens help. Closing the panel leaves active runs running.
- Use `implement --check '["npm","test"]'` with a task to prepare and verify a patch in
  temporary worktrees. Use a trusted, authorized check because it runs on the host against
  generated changes before independent review. Review the patch before running `apply RUN_ID`
  from the original checkout.
- Use `save RUN_ID NAME --user` to register a saved workflow for use across projects.
  Use `resume RUN_ID --snapshot` to replay the saved script.

Workflow scripts and configs execute as local code under Bun. See the guide for current-chat
usage, model routing, plan sizing, keyboard controls, replay, and implementation. [Ultracode guide](docs/ultracode.md).

## Why

The authoring API follows Claude Code's dynamic workflow scripting style for parallel investigation,
verification, and synthesis. The local runner can use Codex with your Codex login, Gemini CLI
with its local authentication, or pi with a configured OpenAI- or Anthropic-compatible endpoint.

## Requirements

- **Node 22.13+** (uses `node:util` `parseArgs`, `AbortSignal.any`).
- **[Bun](https://bun.sh)** — workflow scripts execute in a Bun child process.
- A **[provider config](#provider-config)** for every `run` (`validate`/`list` need none), plus the CLI
  for each backend the config uses:
  - **[Codex CLI](https://github.com/openai/codex)** authenticated via `codex login` (the SDK reuses
    `~/.codex/auth.json`) — for `codex` providers.
  - **Gemini CLI** — for `gemini` providers.
  - **[pi](https://pi.dev)** (`npm i -g @earendil-works/pi-coding-agent`) — for `pi` providers;
    credentials come from a provider env var (e.g. `OPENAI_API_KEY`) or, for a custom `baseUrl`, the
    provider's `apiKeyEnv`.

## Install

```bash
npm install
npm run build      # builds the React viewer into web/ and emits dist/, including dist/cli.js
npm link           # optional: exposes `codex-workflow` and `codex-ultra` on your PATH
```

Check your environment:

```bash
codex-workflow doctor
```

### Run from this checkout

From the repository root, install the locked dependencies and build the local CLI.

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node ./dist/cli.js demo --json
```

`node ./dist/cli.js` runs this checkout. The user-level `codex-workflow` executable in
`~/.local/bin/` runs the installed copy under `~/.local/share/codex-dynamic-workflows/`.
The launcher at `./bin/codex-ultra` uses the `codex-workflow` command on your PATH.
The skill sources in [skills/ultracode](skills/ultracode) and
[skills/codex-dynamic-workflows](skills/codex-dynamic-workflows) include their `agents/openai.yaml`
metadata. Codex discovers the active user-level copies from `~/.codex/skills/`.

## CLI

```text
codex-workflow run <file|name> [options]   Run a workflow file or registered name
codex-workflow resume <runId> [--snapshot] Replay a recorded run
codex-workflow save <runId> <name> [--user] Register the script for reuse
codex-workflow stop-agent <runId> <index>  Stop an active agent
codex-workflow restart-agent <runId> <index> Restart an active agent
codex-workflow implement [--check JSON] -- "task" Prepare a reviewed patch
codex-workflow apply <runId>               Apply the patch to its original clean checkout
codex-workflow list [--json]               List workflows from .claude/workflows and ~/.claude/workflows
codex-workflow serve [--port N] [--open]   Start the local web viewer for runs
codex-workflow validate <file> [--json]    Parse & validate a workflow (no tokens used)
codex-workflow runs [--json]               List recorded run history
codex-workflow show <runId> [--json]       Show a recorded run
codex-workflow doctor                      Check Bun, the provider config, its backends, and the viewer
```

`run` takes a workflow file path (absolute or relative) or a bare registered name. Name lookup scans
project `.claude/workflows` and user `~/.claude/workflows`; file-like targets (`./x.js`, `x.ts`,
etc.) are treated as paths and report a file-not-found error if missing.

`resume <runId>` reruns the original script or registered name from the run's original project.
Pass `--snapshot` to use the script saved with the run. The matching completed prefix can be reused
when the journal has ordered call records. Calls at or after the first mismatch or gap run again.
Older records may reuse results by cache key. Pressing Ctrl-C in a foreground run preserves partial progress and cancels the run. Resume inherits recorded arguments, limits, and provider selection unless
overridden. A changed provider config can affect the calls that run again.

Run options:

The CLI selects and orchestrates; backends/models/tuning live in the [provider config](#provider-config).

| Flag | Meaning |
| --- | --- |
| `--args <json\|@file.json>` | Value exposed to the script as `args` |
| `--config <path>` | Provider config file; auto-discovers `codex-workflow.config.{ts,mts,js,mjs}` when omitted |
| `--provider <name>` | Run-level default provider from the config (per-agent: `agent({provider})`) |
| `--concurrency <n>` | Max concurrent agents (explicit range 1–256, automatic default capped at 16) |
| `--budget <tokens>` | Token budget (estimate) shared across the run |
| `--max-agents <n>` | Hard cap on total `agent()` calls (default 1000) |
| `--agent-retries <n>` | Retries per agent on transient failure (default 2) |
| `--agent-timeout <ms>` | Per-agent total-duration timeout (`0` disables; default 900000) |
| `--cwd <dir>` | Working directory for agents |
| `--bun <path>` | Path to the Bun binary |
| `--idle-timeout <ms>` | Bun child idle watchdog in milliseconds (`0` disables; default 300000) |
| `--json` | Machine-readable output to stdout (suppresses progress) |
| `--quiet` / `--no-progress` | Reduce / plainify progress output |

By default Codex providers have web search + network access on (a provider can opt out with
`webSearch`/`networkAccess`). The pi backend runs with its full built-in tool set
(read/bash/edit/write/grep/find/ls) plus `approve` by default; narrow it with a provider's
`tools` / `excludeTools` / `noTools`. For a provider with a custom `baseUrl`, the runner generates a pi
`models.json` describing the endpoint and injects the key (from `apiKeyEnv`) via env (never written to
disk); for keyless endpoints (Ollama, vLLM, …) omit `apiKeyEnv` and a placeholder is sent instead. pi
exits 0 even on a model error, so failures are detected from the turn's stop reason.

Run history, the per-agent journal, and session links are recorded in a **global** data dir,
`~/.codex-workflow/` (override with `CODEX_WORKFLOW_HOME`), so runs from every project are shared by
one store and one viewer.

### Provider config

A provider config lets a **single run** route different `agent()` calls to different backends and
models. It is a TS/JS file — `codex-workflow.config.{ts,mts,js,mjs}`, auto-discovered in the project
directory then the global data dir, or passed with `--config <path>` — whose default export names a
set of providers (each = a backend + model + endpoint + credential env var):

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

A call resolves a runner in this order:

1. `agent({ provider: 'claude-smart' })` — the named provider.
2. `agent({ model: 'gemini-2.5-pro' })` — the provider declaring that model id (the model is sent to
   the backend). An id served by several providers is ambiguous unless `default` is one of them; an
   unknown id falls through to the default.
3. `--provider <name>` — the run-level default.
4. `config.default`.

A call that resolves to none of these (no provider, an unrecognized model, no `--provider`, no
`default`) is an error. Provider/model are part of each agent's journal cache key, so the same prompt
under two providers is two cache entries and `resume` stays correct. A `ProviderDef` carries every
backend knob beyond `backend`:

- **all backends:** `model`, `models`, `agentTimeoutMs`, `baseInstructions`
- **codex:** `reasoning`, `sandbox`, `approval`, `webSearch`, `networkAccess`, `webSearchMode`
- **gemini:** `geminiCommand`, `yolo`, `args`
- **pi:** `thinking`, `tools`, `excludeTools`, `noTools`, `approve`, `contextFiles`, `piProvider`,
  `baseUrl`, `api`, `apiKeyEnv`, `piCommand`, `args`

`args` is a raw passthrough of extra gemini/pi CLI flags. A pi provider's credentials come from
`apiKeyEnv` (an env var name read at run time); the key is never written to the config, the run
record, or the generated `models.json`.

### Example

```bash
# Validate, then run a bundled example without spending tokens (the fake agent needs no config):
codex-workflow validate examples/hello.js
CODEX_WORKFLOW_FAKE_AGENT=1 codex-workflow run examples/hello.js --args '{"name":"Ada"}'

# Real run against the bundled example config (routes to its `default` provider):
codex-workflow run examples/hello.js --config examples/codex-workflow.config.ts \
  --args '{"name":"Ada"}' --json | jq .result

# Pick a specific provider from the config as the run default, or route per-agent in the script
# with agent({ provider: 'gemini-pro' }) / agent({ model: 'gemini-2.5-pro' }):
codex-workflow run examples/hello.js --config examples/codex-workflow.config.ts --provider gemini-pro
```

`examples/nested-demo.js` demonstrates the `workflow()` nesting primitive (nesting by path; registered
names work when the target workflow is in a discovered workflow directory).

### `examples/`

Sample scripts you run by **path** (`codex-workflow run examples/<file>`).

- `hello.js` — minimal `agent()` + `parallel()` demo.
- `nested-demo.js` — `workflow()` nesting by path (`workflow('examples/hello.js', …)`); run from the repo root.
- `complex-chain.js`, `live-check.js` — small original demos.
- `deep-research.js` — Claude Code's built-in `deep-research` workflow (fan-out → fetch → 3-vote
  verify → synthesize); runnable here as-is.
- `code-review.js` — Claude Code's built-in hidden `code-review` workflow. **Reference only**: it was
  extracted from the compiled client with unresolved `${…}` template placeholders, so it does not
  parse/run; it's included to document the find → verify → synthesize architecture.

## Viewer

A local web viewer (zero server-side runtime dependencies: Node's `http` serves a bundled React/TypeScript SPA) visualizes runs:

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

To browse **all** past runs, start the standalone viewer (foreground; Ctrl-C to stop):

```bash
codex-workflow serve            # opens http://127.0.0.1:4173 (or --port N)
```

## Workflow API

```js
export const meta = {
  name: 'review-changes',
  description: 'Review the diff across dimensions and verify each finding.',
  whenToUse: 'After a logical chunk of work.',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}

phase('Review')
const findings = await pipeline(
  DIMENSIONS,
  (d) => agent(d.prompt, { label: 'review:' + d.key, phase: 'Review', schema: FINDINGS }),
  (review) => parallel(review.findings.map((f) => () =>
    agent('Adversarially verify: ' + f.title, { phase: 'Verify', schema: VERDICT })))
)
return { findings: findings.flat().filter(Boolean) }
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
- `parallel(thunks)` — run `() => …` thunks concurrently; a thrown thunk resolves to `null`.
- `pipeline(items, stage1, stage2, …)` — run each item through all stages independently (no barrier);
  stages receive `(prevResult, originalItem, index)`; a throwing stage drops the item to `null`.
- `workflow(ref, args?)` — run another workflow inline (one level deep), sharing this run's
  concurrency limiter, agent-count cap, token budget, journal, and abort signal. `ref` is a path to a
  workflow file or registered name — a path-like string (`'./other.js'`) or `{ scriptPath }`, resolved
  relative to the run `cwd`, or a bare name resolved from the workflow registry.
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
import { CodexSdkAgentRunner, GeminiCliAgentRunner, PiCliAgentRunner, WorkflowController } from "codex-workflow";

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
npm run typecheck         # tsc over src + tests
npm run test:deepresearch # runs the real Claude deep-research workflow against a stubbed runner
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
See [MCP permissions and controls](docs/ultracode.md#use-it-over-mcp).

Based on [six-ddc/codex-dynamic-workflows](https://github.com/six-ddc/codex-dynamic-workflows) under the MIT license.

## Limitations


- Remote/cloud workflows; a long-running background daemon.
- Claude built-in agent **tool bundles** behind `agentType` — the backends receive `agentType` as a
  prompt role directive (the model adopts the role) but cannot load a per-agent tool set.
