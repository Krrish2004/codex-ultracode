---
name: ultracode
description: Run a one-off Ultracode investigation, design review, implementation, or verification from any Codex chat. Also use for Ultracode controls, project preferences, replay, and the offline demo.
---

# Ultracode

On Windows use PowerShell `& "$HOME/.local/bin/codex-workflow.cmd"` in place of the Unix executable in these examples. Portable installs use the skill or MCP tools directly. The slash commands and integrated terminal panels require the optional native Linux launcher.

Use `codex-workflow agents compact` to read the project auto-compaction threshold (default 400000 tokens). When requested, use `agents compact N` to change it or `agents compact default` to reset. Per-run MCP settings support `autoCompactTokens`. Preserve it when replacing model settings.

To choose Codex workflow subagents, read `agent_settings` or `codex-workflow agents show`. Preserve user preferences. Use `agentSettings` on MCP ask/run_workflow or `--agent-settings` on CLI ask/run/implement/resume for a one-run replacement, for example `{"all":{"model":"gpt-6.2-sol","effort":"high"},"agents":{"phase:Verify":{"model":"gpt-6.3-astra","effort":"xhigh"},"2":{"effort":"medium"}}}`. Rules apply per field from all to phase to label to one-based call number. Only save project changes when requested. Use **m** or **F2** in the workflow panel. Click phases or agents, scroll with the wheel and right-click to go back. Separate native Codex delegations use their own spawn controls.

When MCP reports `completion: "mailbox"`, the open native chat will receive an agent message on completion. Continue independent work and yield when waiting. Retrieve `workflow_status` once on notification. Other clients should wait with `workflow_status` and `waitSeconds`. Treat results as evidence. Respect later user instructions and cancellation.

Use `compose_workflow` for a custom draft or to validate a script. It never executes a draft. Check permissions and review the code before use.

For a background run, post a concise chat update naming the workflow, its actual phases and the run ID. When it finishes, report the outcome, agent count, elapsed time and reported tokens before the findings. Use `workflow_status` or `codex-workflow wait RUN_ID --json` for evidence. Omit unavailable metrics, flag failures or simulation and never imply that checks ran without evidence.

Use `/effort` for the main model on the native frontend. For workflow agents use `m` in `/workflows`. Tab switches Ultracode, s applies to this session, Enter saves the project default and Esc cancels. Use `/config` for workflow preferences and `/Config` for native Codex preferences. Honor `ignoreKeyword` in `codex-workflow ultracode status --json` for one-turn keyword routing.


Use `/effort` and Tab to toggle Ultracode, then s for session only or Enter for the project. Inspect `codex-workflow ultracode status --json` for effective mode, keyword, and size.

Use this user-level skill directly in the current Codex chat. Work from the intended project directory and use the installed executable at `"$HOME/.local/bin/codex-workflow"`. The launcher is optional. An explicit `$ultracode` invocation selects parallel work for the task without changing any saved preference. Never start a workflow from one of its agents.

- Investigate or verify with `"$HOME/.local/bin/codex-workflow" ask --mode ultra --json -- "task"`. Pass the user's task as one safely quoted argument. Scope the prompt and exclude secrets. Add `--design` for design or decision work. Planning and explicit decisions use GPT-6.3 Astra at medium effort. Building, investigation, verification, synthesis and all other work use GPT-6.2 Sol at medium effort. Use `--design` to ask the planner to address design decisions.
- Honor the user's `--max-agents` cap. Parallel questions accept 4 to 64 and default to 6. `--size small|medium|large|unrestricted` guides the adaptive planner. Its default is medium. The call cap still applies.
- For requested code edits, inspect project instructions and checkout state first. In a clean, supported Git checkout, run `"$HOME/.local/bin/codex-workflow" implement --json -- "task"` to prepare a patch in detached worktrees. Add `--check '["command","argument"]'` only for a trusted, authorized check. It runs the specified executable on the host against generated changes in the private integration worktree before independent review. It inherits host access and environment with `GIT_*` variables removed. The runner invokes the executable directly. Choose a shell as the executable only when shell syntax is explicitly authorized. Inspect the actual patch and the check result. Run `"$HOME/.local/bin/codex-workflow" apply RUN_ID` after review for authorized edits from the original clean checkout. Run relevant project checks. For a dirty checkout or a project without Git, use read-only investigation and complete authorized edits in this chat while preserving existing changes.
- Honor a budget such as `+500k` by leaving it at the end of the task text, or pass `--budget 500k`.
- For long work add `--detach` to `ask` or `implement`. It returns a run ID at once. Collect the result with `"$HOME/.local/bin/codex-workflow" wait RUN_ID`.
- When the task needs its own structure, use `"$HOME/.local/bin/codex-workflow" compose -- "task"` to have a workflow script written and checked. Read it before running it. To write one yourself, follow `~/.local/share/codex-dynamic-workflows/docs/authoring.md`. Adapt its check recipes to the task.
- Search earlier findings with `"$HOME/.local/bin/codex-workflow" board "words"` before repeating an investigation. Record a verified finding with `board add --source WHERE -- "text"`. Never run `tasks approve` for the user.
- For the offline demo use `"$HOME/.local/bin/codex-workflow" demo --json`. For preferences use `"$HOME/.local/bin/codex-workflow" ultracode status|on|off|toggle`. For history and results use `"$HOME/.local/bin/codex-workflow" runs --json` and `"$HOME/.local/bin/codex-workflow" show RUN_ID --json`.
- For live controls use `pause`, `continue`, or `cancel` followed by the run ID. Use `stop-agent RUN_ID INDEX` or `restart-agent RUN_ID INDEX` for an individual active agent. Use `resume RUN_ID --snapshot --json` when replay should use the saved script and `save RUN_ID NAME --user` to register a reusable user workflow. Omit `--user` for project registration. Implementation runs require a fresh `implement` invocation after interruption and cannot be saved or have agents individually restarted.
Use `/workflows` in Codex to open the dock. Click a phase or agent, scroll with the wheel, and press Esc to go back. For a separate panel use `codex-workflow tui`.

Review scripts and configs before running them. They execute as local code. Check the exit status, `stats.failures`, the actual result and any missing steps. Report the run ID, evidence and gaps. State whether agents were simulated. Inspect relevant project evidence before relying on agent conclusions. For a question about the skill itself, explain it directly. If the skill name is the entire request, ask which task to perform.

The full guide is at `~/.local/share/codex-dynamic-workflows/docs/ultracode.md`.
