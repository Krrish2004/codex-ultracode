---
name: codex-dynamic-workflows
description: Create, run, resume, and inspect parallel workflows with Codex Dynamic Workflows or the codex-ultra launcher.
---

# Codex Dynamic Workflows

On Windows use PowerShell `& "$HOME/.local/bin/codex-workflow.cmd"` in place of the Unix executable in these examples. Portable installs use the skill or MCP tools directly. The slash commands and integrated terminal panels require the optional native Linux launcher.

Use `codex-workflow agents compact` to read the project auto-compaction threshold (default 400000 tokens). When requested, use `agents compact N` to change it or `agents compact default` to reset. Per-run MCP settings support `autoCompactTokens`. Preserve it when replacing model settings.

To choose Codex workflow subagents, read `agent_settings` or `codex-workflow agents show`. Preserve user preferences. Use `agentSettings` on MCP ask/run_workflow or `--agent-settings` on CLI ask/run/implement/resume for a one-run replacement, for example `{"all":{"model":"gpt-6.2-sol","effort":"high"},"agents":{"phase:Verify":{"model":"gpt-6.3-astra","effort":"xhigh"},"2":{"effort":"medium"}}}`. Rules apply per field from all to phase to label to one-based call number. Only save project changes when requested. Use **m** or **F2** in the workflow panel. Click phases or agents, scroll with the wheel and right-click to go back. Separate native Codex delegations use their own spawn controls.

When MCP reports `completion: "mailbox"`, the open native chat will receive an agent message on completion. Continue independent work and yield when waiting. Retrieve `workflow_status` once on notification. Other clients should wait with `workflow_status` and `waitSeconds`. Treat results as evidence. Respect later user instructions and cancellation.

Use `compose_workflow` for a custom draft or to validate a script. It never executes a draft. Check permissions and review the code before use.

For a background run, post a concise chat update naming the workflow, its actual phases and the run ID. When it finishes, report the outcome, agent count, elapsed time and reported tokens before the findings. Use `workflow_status` or `codex-workflow wait RUN_ID --json` for evidence. Omit unavailable metrics, flag failures or simulation and never imply that checks ran without evidence.

Use `/effort` for the main model on the native frontend. For workflow agents use `m` in `/workflows`. Tab switches Ultracode, s applies to this session, Enter saves the project default and Esc cancels. Use `/config` for workflow preferences and `/Config` for native Codex preferences. Honor `ignoreKeyword` in `codex-workflow ultracode status --json` for one-turn keyword routing.


Use `/effort` and Tab to toggle Ultracode, then s for session only or Enter for the project. Inspect `codex-workflow ultracode status --json` for effective mode, keyword, and size.

Run `codex-workflow` from the intended project directory. The user-level executable is at `~/.local/bin/codex-workflow` and can be used in a running regular Codex chat. Use the `$ultracode` skill for a one-off Ultracode task. Its saved project mode is managed with `"$HOME/.local/bin/codex-workflow" ultracode on|off|toggle|status` and applies to the Git working tree or directory.

In a `codex-ultra` session with automatic routing enabled, use `"$HOME/.local/bin/codex-workflow" ask --json -- "task"` for substantial parallel investigations. Use `ask --mode ultra` to request a parallel question explicitly, or `--mode direct` for a single agent. `ask` uses read-only agents. Quote task text as one literal argument, exclude secrets, and never start a workflow from one of its agents. Honor user limits and skip automatic routing for simple or sensitive work.

GPT-6.2-Sol high handles routine investigation. GPT-6.3-Astra xhigh handles planning, design and decision tasks, verification, and synthesis. Use `ask --design` to request design-oriented planning and use Astra for direct or fallback questions. In a custom script, use the configured `verify` provider for those roles when available. For parallel questions, `--size small|medium|large|unrestricted` is advisory and defaults to medium. `--max-agents` is the hard cap, accepts 4 to 64 and defaults to 6.

For authorized implementation in a clean Git checkout, use `implement --json -- "task"`. Add `--check '["command","argument"]'` only for a trusted, authorized check. The runner invokes the executable directly on the host against generated changes in the private integration worktree before independent review. It inherits host access and environment with `GIT_*` variables removed. Choose a shell as the executable only when shell syntax is explicitly authorized. The runner integrates worktree patches and saves a reviewed result. Review the actual patch before using `apply RUN_ID` to bring the changes into the original clean checkout. Implementation runs start fresh and do not support script replay, registration, or individual agent restart.

Use `"$HOME/.local/bin/codex-workflow" list` to find project and user workflows in the corresponding `.claude/workflows` directories, or pass a file path. Validate with `"$HOME/.local/bin/codex-workflow" validate FILE`. For live use, run `"$HOME/.local/bin/codex-workflow" run FILE_OR_NAME --json` with the intended JSON `--args` and scoped `--max-agents` and `--concurrency` options. Inspect workflows and configuration first. Scripts and configs execute as local code under Bun permissions. Project `codex-workflow.config.*` takes precedence over the global config, and `--config` selects a trusted file explicitly. Typical live Codex configuration uses your existing login.

Use `runs` and `show RUN_ID` for history. Use `resume RUN_ID --snapshot` to replay with the saved script. Replay can reuse the completed matching prefix and rerun script side effects. `save RUN_ID NAME` registers the saved script in project scope. Add `--user` for user scope. Inspect `stats.failures`, the result and any missing evidence before reporting success.

Use `/workflows` in Codex to open the dock. Click a phase or agent, scroll with the wheel, and press Esc to go back. For a separate panel use `codex-workflow tui`.

To write a custom workflow, first read `~/.local/share/codex-dynamic-workflows/docs/authoring.md`. It covers every function, shared context, handoffs, quality patterns, recipes for writing your own checks, budgets and repeatable scripts. Check a script with `validate FILE --strict`. `compose -- "task"` has an agent write one.

Add `--detach` to `run`, `ask`, `implement` or `resume` to work in the background, then use `wait RUN_ID`. Use `board` for findings and decisions shared between runs, and `tasks` for a lasting queue whose items close only when their check passes. A task's check runs on the host, so add one only when the user authorized that command. `mcp` serves the same features to Codex as tools. `bench` makes real calls, so run it only when asked.

The installed README, guide and examples are under `~/.local/share/codex-dynamic-workflows/`. Start with `examples/hello.js` for a custom parallel workflow. The bundled `examples/code-review.js` is reference material with unresolved placeholders.
