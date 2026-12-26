# Ultracode for Codex

## Use it in Codex

When the standalone default launcher is installed, use `codex` or `codex resume` with your usual model and profile. `codex-stock` opens the original CLI directly. Scripts, SDK calls and service commands use stock Codex automatically. The optional `codex-ultra` entry point selects its own profile. At an empty Codex prompt, type `/ultracode` and press **Space** to insert `$ultracode`. **Tab** and **Enter** also expand the command when it is typed on its own. Type your task and press **Enter** to submit it. This invokes Ultracode for one task. Use `/effort` and Tab to toggle the project preference.

In a regular Codex chat or an existing session, type `$ultracode` followed by the task directly. The user-level skill is installed in `~/.codex/skills/ultracode/` and runs `~/.local/bin/codex-workflow` from the intended project directory.

```text
$ultracode Trace how retries propagate through this project and verify the answer.
$ultracode Compare two designs for the retry queue. Use at most 12 agent calls.
```

Use the installed executable from the project directory or supply `--cwd`. The examples use its full path so they also work when it is off your PATH. A one-off invocation leaves the saved project preference as it was.

```bash
"$HOME/.local/bin/codex-workflow" ask --mode ultra --json -- "Trace how retries propagate through this project"
"$HOME/.local/bin/codex-workflow" ask --mode ultra --design --size large --max-agents 12 -- "Compare two designs for the retry queue"
"$HOME/.local/bin/codex-workflow" demo --json
```

`ask` uses read-only Codex agents with network access and web search disabled. Real calls use your local Codex login and count toward usage. The offline demo simulates five agents. With the project preference off, plain `ask` uses one agent. `--mode direct` and `--mode ultra` override the preference for a single question. Use `codex-workflow ultracode on|off|status|toggle` to manage the preference for a Git working tree or a directory outside Git.

## How parallel questions run

The planner proposes named phases with tasks and dependencies. The runner validates the plan and can start independent tasks together as their prerequisites finish, including tasks in different phases. If a prerequisite returns no evidence, the runner skips dependent tasks and reports the gap. An unusable plan falls back to scoped questions. A reviewer cross-checks the findings and can request a targeted evidence follow-up when the budget allows. The final answer identifies gaps.

Routine investigation uses GPT-6.2-Sol at high effort. Planning, design and decision tasks, verification, and synthesis use GPT-6.3-Astra at xhigh. `--design` asks the planner to address design decisions explicitly and uses Astra for direct answers and fallback questions. Adaptive plans still route each role by its task kind.

`--size` gives the planner a target for the total calls in an Ultracode question. The default is `medium`, and the hard call cap still applies.

| Value | Advisory target |
| --- | --- |
| `small` | Up to 4 calls |
| `medium` | Up to 9 calls |
| `large` | Up to 49 calls |
| `unrestricted` | The planner gets no advisory target |

`--max-agents` is the hard cap for a parallel question, from 4 to 64, with a default of 6. The plan reserves one call each for planning, verification and synthesis. The default concurrency for questions is 3.

## Routing and review

Use `codex-ultra --effort ultracode` or `codex-ultra --ultracode` to start with a temporary override.
The setting belongs to that launcher and its project. A separate launcher can use another setting.
Within a native chat, `codex-workflow ultracode session on|off|toggle` changes the current thread’s override. A new chat in the same launcher starts with the launcher or project default.
Setting the project mode explicitly clears the current override and uses the new
project default. The status JSON reports the effective state, session flag, keyword preference and size.

A standalone word `ultracode` in an `ask` task or panel question activates parallel work for that
question only. It also matches a mention in prose. Use `--mode direct` to override it or
`codex-workflow ultracode keyword off` to disable it for the project. Restore it with `keyword on`.
Use `codex-workflow ultracode size large` to save a planning guideline. An explicit `ask --size`
wins. Size does not raise the hard call limit.

For wide plans, independent reviewers examine batches targeting five reports each, within the call
limit. Each can request a follow-up for its own batch. Follow-ups run concurrently and a further
review checks new evidence if capacity allows. The workflow reserves a final synthesis call
and flags missing reports, unreviewed findings and unchecked repairs.

## Effort and session switch

In `codex`, type `/effort`. Use ←/→ or click the slider for the current chat model’s reasoning level.
**Tab** switches automatic Ultracode routing independently. **s** applies changes to this session
only. **Enter** uses the same scope rules as Codex’s model picker and saves an Ultracode toggle for the project. **Esc** cancels. Use `/model` to switch models.
The native picker reads the supported levels and current effort from the active Codex thread.
The standalone effort editor and fallback client can only change workflow defaults. They cannot
change a running chat model. Use **m** inside `/workflows` to set agent-specific overrides.
Type `/config` for workflow preferences, or `/Config` for the original Codex settings.
Outside the launcher use `codex-workflow effort` or `codex-workflow config`. Session-only changes
require a launcher. A direct Codex delegation uses the main agent's native spawn options.

In the bundled native frontend, a standalone keyword in the chat composer displays a one-turn
hint. **Alt+W** changes the trigger without editing the message. It does not disable an already
enabled project preference. The launcher communicates that choice to the CLI using its private
session directory. Explicit `--mode` still overrides routing.

## Automatic context compaction

Ultracode requests compaction at **400,000 context tokens** by default. Codex caps the
threshold at 90% of the effective model context window. A 272,000-token window therefore
compacts by 244,800 tokens even when the requested limit is higher. This is independent
of the workflow output budget.

```bash
codex-workflow agents compact           # inspect the project limit
codex-workflow agents compact 320000    # change only this limit
codex-workflow agents compact default   # restore 400000
```

The main agent can use the command above to preserve other routing rules. In MCP, include
`autoCompactTokens` in the complete `agent_settings` object or supply it in `agentSettings`
on an individual run. Changes affect new workflow runs and the next interactive Codex
launch. Resuming a workflow uses the recorded settings unless explicitly overridden.
Library callers that inject a preconstructed Codex SDK client must configure the threshold
on that client at construction. The CLI and MCP server create their own clients.

## Choose models and reasoning effort

Press **m** in history, the phase view or agent details. Press **F2** while composing.
Use ↑/↓ to select a field, ←/→ to cycle values, or the mouse wheel over a field.
Set **Apply to** to all agents, a call number, a named phase or an agent label.
Press **Enter** to save, **r** to clear the selected rule, or **Esc** to discard the draft.
Changes apply to future Codex workflow runs in this project. Running calls retain their settings.

The main agent can read project settings with `agent_settings` on the workflow MCP server.
Pass a complete `settings` object to replace the project preferences, or pass `agentSettings`
to `ask` or `run_workflow` to replace them for one run. The same interface is available from the CLI.

```bash
codex-workflow agents show
codex-workflow agents set --agent-settings '{"all":{"model":"gpt-6.2-sol","effort":"high"},"agents":{"phase:Verify":{"model":"gpt-6.3-astra","effort":"xhigh"},"2":{"effort":"medium"}}}'
codex-workflow ask --mode ultra --agent-settings '{"all":{"model":"gpt-6.3-astra","effort":"xhigh"}}' -- "Review the project"
codex-workflow agents reset
```

Each field inherits in order from workflow defaults, all agents, phase, label and finally the
one-based call number. Keys such as `label:Read guide` and `phase:Verify` match exactly. Numbers
follow dispatch order, which can differ across plans. Resume reuses the recorded choices unless
overridden. Permission boundaries are selected before model overrides. Other providers and
the parent Codex model are independent. The CLI accepts custom model IDs for compatible providers.
Actual availability depends on the selected account. The TUI omits unsupported effort choices
for known models. Model and effort are recorded for new calls; token counts require usage data.

## Panel and controls

Open `codex-workflow tui [RUN_ID]` in a terminal. It draws below the current prompt and leaves earlier terminal output visible. Press **z** to expand it or start with `--fullscreen`. The editor supports arrow keys, Home, End, Delete, Ctrl+A and Ctrl+E.

When the native client shows a workflow below the empty prompt, press **↓** to highlight it. **Enter** opens its phases. **↑** or **Esc** clears the highlight without interrupting the turn. While you edit a draft or use history, the arrows keep their usual meaning.

The footer prioritizes the most recently started active run in the current chat. When all runs stop, it shows the latest result for up to a minute. The panel retains that thread’s history across resumes. Older records without an owner are available through the standalone viewer outside Codex.

In the launcher, type `/workflows` at the empty prompt and press Enter to open a dock below the conversation with up to 12 rows. On terminals with fewer than 12 usable rows it starts zoomed. Closing the dock leaves the Codex conversation and any detached workflows running.

At 62 columns and seven panel rows or more, the workflow view places phases beside agents. Agent details keep the agent list visible beside the prompt, recent tool metadata and outcome. Smaller terminals use a single list. Older runs may lack timing or usage.

The optional `codex-ultra` launcher adds a chat-scoped panel through a private tmux session. Use `codex-ultra -C /path/to/project` to launch in a specific project. The launcher uses `~/.codex/codex-ultra.config.toml` when it is installed and you did not select a profile. Automatic routing is guided by instructions to the interactive agent. Sessions with custom developer instructions use explicit skill or CLI requests.

| Key | Action |
| --- | --- |
| **m / F2** | Open model and effort settings. Use F2 in the editor. |
| **Mouse** | Click a phase, agent, prompt or shortcut. Scroll with the wheel. Right-click to go back. |
| **Alt+W** | Ignore or restore the keyword for this question in the workflow editor. |
| **Enter** | Enter the agent list from phases, then open the selected agent. In details, expand or collapse the prompt and activity. |
| **↑ / ↓** | Navigate phases and agents. In details, switch agents and use **j / k** to scroll. |
| **F9** | Cycle the saved plan size in the parallel question editor. |
| **a** | Follow the newest running agent in the tree. Manual navigation stops following. |
| **[** and **]** | Jump to the previous or next phase in the tree, or switch agents in details. |
| **z** | Switch the standalone viewer between inline and full screen outside the editor. |
| **n**, **Tab**, **F8**, **Enter** | Open the question editor, switch the question between regular and design work, cycle the Ultracode call limit through 6, 12, 24 and 64, then review the question before launching. Confirm with **y**. |
| **↑** / **↓**, **j** / **k**, **Enter** / **→**, **Esc** / **←** | Navigate, inspect a row or phase, and go back. |
| **[** / **]** | Show the previous or next visible agent from agent details. |
| **o**, **l**, **f**, **?** | Show result and inputs, show logs, filter by status, or show help. |
| **p** | Pause dispatch or continue. In-flight agents can finish while paused. |
| **x** or **r** on an active agent | Request a stop or restart from the tree or agent details, then confirm. |
| **x** on a phase | Request cancellation of the active run, then confirm. |
| **r** on a finished run, or on a phase of an interrupted run | Request replay from the journal, then confirm. Use the CLI to replay the saved snapshot specifically. |
| **s**, **d**, **q** | Save an eligible completed run (Tab switches between project and user), start the offline demo from history, or close the panel. |

From the CLI, use `runs --json` to find a run and `show RUN_ID --json` to inspect it. Run controls take the run ID. Individual controls also take the active agent's positive index from the run view.

```bash
"$HOME/.local/bin/codex-workflow" pause RUN_ID
"$HOME/.local/bin/codex-workflow" continue RUN_ID
"$HOME/.local/bin/codex-workflow" stop-agent RUN_ID 2
"$HOME/.local/bin/codex-workflow" restart-agent RUN_ID 2
"$HOME/.local/bin/codex-workflow" cancel RUN_ID
```

Inspect the result, reported failures and missing evidence before relying on a completed run.

## Replay and save workflows

```bash
"$HOME/.local/bin/codex-workflow" resume RUN_ID --snapshot --json
"$HOME/.local/bin/codex-workflow" save RUN_ID retry-review
"$HOME/.local/bin/codex-workflow" save RUN_ID shared-retry-review --user
"$HOME/.local/bin/codex-workflow" run shared-retry-review \
  --config "$HOME/.local/share/codex-dynamic-workflows/workflows/readonly.config.mjs" \
  --args '{"task":"Review retry behavior","ultra":true}' --json
```

By default, `resume` resolves the original registered name or script path. `--snapshot` uses the script saved with the run. Replay uses saved arguments and limits unless overridden. When the original record has ordered agent calls, the matching completed prefix can be reused. At the first missing, unfinished, or changed call, the remaining suffix runs again. Older records can fall back to key-based reuse. Replay is best-effort and runs the script again, including code outside agent calls. It can read changed project files or provider configuration. Run it in the original project.

`save` copies the saved script under a new name in the current project's `.claude/workflows/`. With `--user` it registers in `~/.claude/workflows/` for reuse across projects. Choose an unused name in that scope. A saved script runs with the arguments and provider configuration for its new invocation. Inspect scripts and configs before running them. Bun executes them as local code with your permissions.

## Implement in temporary worktrees

```bash
"$HOME/.local/bin/codex-workflow" implement --check '["npm","test"]' --json -- "Fix retry cancellation"
"$HOME/.local/bin/codex-workflow" show RUN_ID --json
"$HOME/.local/bin/codex-workflow" apply RUN_ID
```

Start from a clean Git checkout with a committed HEAD and all tracked files visible. The built-in worktree path supports regular files. Repositories with tracked symlinks or submodules require another implementation path. `implement` creates detached temporary worktrees for planning, each writer, and integration review. The planner assigns up to 16 tasks with disjoint exact file paths. The call limit decides how many: 3 with the default of 6 calls, and up to `--max-agents` minus 4 with more. The runner checks the writers' actual diffs against those assignments and integrates their changes in a separate checkout. `--design` uses Astra for writers as well as planners and reviewers. `--max-agents` accepts 3 through 64 and defaults to 6. A rejected patch can be repaired and reviewed again up to three times within the call budget.

Use `--check` only for a trusted executable authorized to run against generated changes. Pass its executable and arguments as a JSON array. The runner executes it on the host in the private integration worktree before the independent reviewer sees the patch. It inherits the host process’s access and environment, with `GIT_*` variables removed. The runner starts the specified executable directly. To use shell syntax, explicitly choose a shell as the executable. The check runs once per review with a two-minute timeout and must succeed while leaving the integrated patch intact. The run returns a path to the approved patch and check evidence, if supplied. Review the actual patch and result before applying. `apply` requires the original clean Git checkout at the same base commit and verifies patch integrity. It writes unstaged changes.

For an interrupted implementation, start a fresh `implement` run. Implementation runs cannot use `resume`, `save`, or individual agent restart. The dedicated implementation command fails when its Git staging cannot proceed. Generic custom-script worktree isolation can fall back to the original working directory if a detached checkout cannot be created.

## Background runs

```bash
"$HOME/.local/bin/codex-workflow" ask --mode ultra --detach --json -- "Trace retries +500k"
"$HOME/.local/bin/codex-workflow" wait RUN_ID --timeout 600
```

`--detach` works with `run`, `ask`, `implement` and `resume`. It returns the run ID at once and shows a desktop notice when the run finishes. `wait` prints the result. A budget such as `+500k` or `+1.5m` at the start or end of an `ask` or `implement` task sets the output token limit. `--budget 500k` does the same for any run.

## Write a workflow for one task

`compose -- "task"` has one agent write a workflow script and checks it in strict mode. Add `--run` to see the script, approve it and run it with read-only agents. It needs a terminal. The agents are read-only, but the script itself runs as local code on your machine, so read it before you agree. The [authoring guide](authoring.md) covers every function, shared context, forking and the quality patterns.

## Share findings and tasks

```bash
"$HOME/.local/bin/codex-workflow" board add --source src/retry.ts:40 --confidence 0.9 -- "Retries ignore cancellation"
"$HOME/.local/bin/codex-workflow" board retries
"$HOME/.local/bin/codex-workflow" tasks add --check '["npm","test"]' -- "Fix retry cancellation"
"$HOME/.local/bin/codex-workflow" tasks claim
"$HOME/.local/bin/codex-workflow" tasks complete TOKEN
```

The board and queue belong to the project and last between runs. A claim expires and returns to the queue if its worker disappears. A task closes only when its check exits with code 0. A task without a check waits for a person to run `tasks approve ID`. Checks run on your machine with your permissions.

## Use it over MCP

```bash
codex mcp add codex-workflow -- "$HOME/.local/bin/codex-workflow" mcp
```

While a run is active, `workflow_status` lists active agent indices, labels and phases. Use `control_workflow` with `runId` and `pause` or `continue` as the action. For `stop-agent` and `restart-agent`, include the agent index.

The MCP `ask` tool also accepts `size`, `design` and `concurrency` (1–64). This lets Codex start, watch and stop workflows, and use the board, without shell commands. By default agents are read-only, only workflows from your home folder can start, and four can run at once. `--allow-scripts` also accepts inline and project scripts. `--allow-write` uses the project's own provider config. Scripts and config files are local code, so either flag gives the client the same access to your machine that you have. `--allow-checks` lets a completed task run its check command, with your environment variables. The end of a failed check's output is saved on the board, where agents can read it. Workflow agents never receive this server, so they cannot start more workflows.

## Compare context methods

`bench` measures fresh prompts, a shared context and a forked session on the same questions, with tokens, time and correctness. It makes real calls that count toward your usage. Forked sessions have not yet been confirmed to reuse the prompt cache, so measure before relying on `fork` to save tokens.

## Attribution and evidence

Ultracode is an independently implemented user-level Codex skill and terminal runner inspired by Claude Code Dynamic Workflows. The optional launcher provides a tmux bottom dock and a project preference. Stock Codex has no native toggle for this integration. The bundled read-only workflow uses local project scope and a six-call default. [Anthropic's Dynamic Workflows documentation](https://code.claude.com/docs/en/workflows).

The saved records from three Claude Code sessions show phase overlap, per-agent errors in completed runs, and mixed cached and fresh work. [Sanitized session analysis](claude-run-evidence.md).

The local Claude Code 2.1.353 executable's `.bun` section starts at decimal file offset 85,835,776 and spans 238,477,281 bytes according to REA's objdump evidence `ev_e8556b6ad5d0f7c1bb1e77fb02b4aed9f45fc36d3e37e0fd3f2fdd78c7cab8b9`. Static clues in the embedded bundle include the following decimal file offsets.

| Offsets | Indication |
| --- | --- |
| 107280861–107281376 | Positional journal matching and invalidation of the remaining suffix |
| 107278158–107278317 | Output budget exhaustion while in-flight work can finish |
| 107289035 | Concurrency range of 1–256 |
| 112532660, 112532720, 112532766 | Advisory plan sizes under 5, 10 and 50 |
| 101799336, 101865926 | Per-agent retry and skip |

REA parsed a budget helper at offsets 107285017–107285266 under evidence ID `ev_a0b3230302468e5c54e8bd54da7b95a3292cb21502307215c656b4cc2dce98a5`. These observations are static clues. Runtime branch behavior remains unverified. The local Ultracode changes use independently written code.

### Claude Code 2.1.358 comparison

REA section-header evidence `ev_7440d2e38e58c07e93022b6e891cb278dfb026c61461fae5ec1ad009d4f7d064`
identified the embedded Bun section. String inspection of that local executable found these
decimal byte offsets. These clues guide the independently implemented behavior. They do not
establish identical runtime behavior or comparative performance.

| Offset | Observation | Codex implementation |
| --- | --- | --- |
| 105078623 | Per-turn keyword | Task parser and editor |
| 105086043 | Session preference | Private launcher override |
| 110046570 | Workflow history | `/workflows` dashboard |
| 112756622 | Planning sizes | Project defaults, CLI and F9 |
| 113860180 | Batched verification | Parallel batch checks and repair review |

## Native Codex footer

Register the MCP server as above, start Codex, and use `/statusline` → **Choose a status line provider** → **Codex Ultracode**. To set it in your Codex configuration instead, add the following key inside the existing `[tui]` table.

```toml
status_line_provider = { server = "codex-workflow", tool = "workflow_footer" }
```

The footer shows model, directory and thread, plus the current project's active workflow or the latest completion for 60 seconds. Its fraction measures finished calls among calls dispatched so far. Token counts appear only when reported. Parallel runs in the same project share the meter. The native footer is independent of the launcher. The /workflows panel requires the launcher. The standard Codex binary retains its native transcript. The optional custom frontend in the launcher renders agent lifecycle rows and direct workflow MCP cards. See [native frontend](native-frontend.md).
