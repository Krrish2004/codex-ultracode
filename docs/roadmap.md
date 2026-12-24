# Roadmap: 27 additions and fixes

Compared against the documented behaviour of Claude Code's Workflow tool (ultracode) on 2026-12-25.
Baseline: 294 tests pass, 0 fail, 3 skipped.

Build order: C, then A, B and D. Tick an item only when its tests pass.

## A. Context and cost

- [ ] 1. **Context pack.** One agent reads the common files once and saves only the useful parts.
- [ ] 2. **Context forking.** Start agents from a shared session through `codex exec fork`. The SDK has no fork method.
- [ ] 3. **`agent({ context, fork })`.** Scripts choose which agents share which context.
- [ ] 4. **Cache-friendly prompts.** Put shared text first and the phase, label and task last.
- [ ] 5. **Cache warm-up.** Let one agent start before launching the rest of a group.
- [ ] 6. **Stale checks.** Hash source files and rebuild the parts of a pack that changed.
- [ ] 7. **Smaller handoffs.** Pass summaries and file references between agents, not full reports.
- [ ] 8. **Full usage tracking.** Record input, cache reads, cache writes, output and cost per agent.
- [ ] 9. **Benchmark.** Compare fresh, pack and fork runs on cost, time and correctness.

## B. Missing from ultracode

- [ ] 10. **Effort per agent.** `effort` is currently ignored without a warning.
- [ ] 11. **Real agent types.** Give each `agentType` its own instructions, tools and model.
- [ ] 12. **Tool and MCP control per agent.**
- [ ] 13. **Custom scripts per task.** Have Codex write a workflow that fits the job.
- [ ] 14. **Script-writing guide.** Add a full authoring reference to the skill.
- [ ] 15. **Quality patterns.** Judge panels, skeptic votes, loop until dry, varied searches, completeness check.
- [ ] 16. **Background runs.** Add a CLI launch that returns at once and gives notice on completion.
- [ ] 17. **MCP server.** Let Codex start and check workflows without shell commands.
- [ ] 18. **Budgets in plain words,** such as `+500k`.
- [ ] 19. **Optional strict mode.** Block clocks, randomness and file access so replays are reliable.
- [ ] 20. **Larger implementations.** Go beyond three writing tasks and one repair.

## C. Problems to fix

- [ ] 21. **Possible lost work.** A worktree whose agent committed its changes looks clean and is removed.
- [ ] 22. **Late schema checks.** Reject invalid schemas before paying for an agent run.
- [ ] 23. **Expensive JSON retries.** Ask the same session to correct its output instead of rerunning the task.
- [ ] 24. **Nested failures.** A failed `workflow()` inside `parallel()` should become `null`, not stop the run.

## D. Agent coordination

- [ ] 25. **Shared findings and decisions** with source, date and confidence.
- [ ] 26. **Lasting task queue** with claims, expiry and dependencies.
- [ ] 27. **Proof of completion.** A task closes only when its check passes.

## Open question

It is not yet confirmed that forked Codex sessions reuse the prompt cache. Test this with real calls before
building on item 2. If they do not, rely on smaller packs and shared prompt prefixes.
