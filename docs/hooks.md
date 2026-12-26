# Workflow lifecycle hooks

Use hooks to reject a run before it starts, check each new agent or record outcomes locally.
Hooks are off by default. Create `~/.codex-workflow/hooks.json` in your user home to enable them.
The runtime ignores project hook files and the `CODEX_WORKFLOW_HOME` data directory override for this purpose.

For example, this configuration requires strict mode and records terminal workflow events.
Replace the executable and script paths with absolute paths on your machine.

```json
{
  "WorkflowStart": ["/usr/bin/node", "/home/ada/bin/require-strict.cjs"],
  "WorkflowStop": ["/home/ada/bin/record-run"],
  "WorkflowError": ["/home/ada/bin/record-run"]
}
```

The file `require-strict.cjs` can be as short as this.

```js
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.exitCode = input.strict === true ? 0 : 1;
```

Each event accepts one argument array. The first item must be an absolute executable path.
A missing file or empty object disables all hooks. Unknown events, malformed commands and
untrusted files prevent launch. Use a regular file up to 64 KiB and a real parent directory.
On POSIX both must belong to your user and deny group and other writes. Only configure trusted
programs. Commands execute as your user from your home directory with a minimal environment
(`HOME` and a system `PATH`). No shell interprets the arguments. Standard output and error are discarded.

## Event contract

A hook receives one JSON line on standard input. Common fields are `event`, `runId` and `cwd`
(the project directory). Treat workflow-supplied metadata as untrusted data. The runtime omits
prompt bodies, results, workflow arguments, provider credentials and raw errors. Names, paths
and labels may still contain private information.

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `WorkflowStart` | Once before executing a top-level workflow. CLI run and resume check before importing provider configuration. | `strict`, plus available name, scriptPath, resume, implementation and numeric limits |
| `AgentStart` | Once before an uncached agent starts, including before session priming. | `index` (1-based), `label`, and available phase, provider, model, effort, agentType and requested access |
| `AgentStop` | An admitted call finishes or is stopped or skipped. | Agent metadata and `status` of completed, stopped or skipped |
| `AgentError` | An admitted call fails or is cancelled. | Agent metadata and `status` of failed or cancelled |
| `UsageLimit` | When local spending reaches the budget, the call cap refuses another agent or a provider reports throttling or quota exhaustion. | See below |
| `WorkflowStop` | A workflow returns, including when failed agents returned null. | `status` of completed or partial |
| `WorkflowError` | An admitted workflow fails or is cancelled. | `status` of failed or cancelled |

**Only WorkflowStart and AgentStart can veto work.** Exit zero to continue. Any other exit,
a spawn error or a five-second timeout denies the operation. A denied start has no matching
stop event. An agent veto rejects the call and propagates through parallel and pipeline helpers.
Other hook failures produce a warning and preserve the outcome. Hooks cannot grant permissions
or change model settings, prompts, results or budgets.

A resume checks the workflow again. Cached calls skip all agent hooks. Automatic retries,
repairs and operator restarts share one admission and one terminal event per logical call.
Nested workflows share the top-level lifecycle and limits. Parallel events may overlap.
Notifications are best effort, so abrupt process termination can interrupt delivery.

Hooks do not sandbox workflows. Only run trusted scripts and provider configurations.
Avoid starting another workflow from a hook because it will trigger the same hooks.

## Usage limits and recovery

Local `UsageLimit` events carry `kind` (`tokenBudget` or `maxAgents`), `limit` and `used`.
Each local limit emits at most once per run. The first recognized provider limit for each
logical agent emits `kind` (`providerRateLimit` or `providerQuota`), `index`, `attempt`,
`retry` and any known `backend` and `provider`. The `retry` flag indicates that recovery is
planned. Cancellation, a pause or another agent spending the remaining budget can still intervene.

The runtime checks provider error codes, HTTP status and retry headers. For transports that
only expose text it recognizes common rate-limit and usage-limit messages. A transient limit
can retry within the existing attempt allowance when the runner confirms restricted execution.
The Codex runner requires read-only access, disabled network and MCP tools, and approval policy
`never`. Retries use the normal exponential delay and respect a longer provider delay up to
five seconds. A longer cooldown, a provider refusal, exhausted quota, observed work, a fork or
a worktree ends that call without an automatic retry. Setting `--agent-retries 0` also disables
this recovery. A limit hook cannot raise the allowance or authorize new work.
