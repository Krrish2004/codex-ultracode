export const meta = {
  name: "terminal-integration",
  description: "Exercise workflow controls, write the terminal guide, and check the implementation.",
  phases: [{title:"Parallel integration"}, {title:"Collect evidence"}],
}
const jobs = [
  ["Control tests", "Add only tests/control-cli.test.ts. Test real CLI pause, continue, cancel and resume with fake agents in a temp data directory using node:test. Use node dist/cli.js as tests do. Build will be done later by the parent process. No production edits."],
  ["Terminal guide", "Update only README.md. Add a concise section near the top describing codex-ultra (opt-in private tmux launcher F6 panel and F7 project toggle), codex-workflow tui, demo, ask, --tui, ultracode on/off/status/toggle, pause, continue and cancel. Explain read-only ask vs existing run, agent cost, trust, no change to stock Codex, demo simulation. Check src/cli.ts, src/cli/terminal-view.ts, bin/codex-ultra and workflows. Do not change other sections except reconciling contradictions."],
  ["Integration review", "Read only. Review src/cli/commands.ts, src/cli/control.ts, src/cli/snapshot.ts, bin/codex-ultra and workflows/ask.js to identify up to three concrete correctness or operational problems. Include file paths and fixes. No file changes."],
]
phase("Parallel integration")
const reports = await parallel(jobs.map(([label,prompt]) => () => agent(
   "Work in this local CLI repo, alongside other agents. Leave all unrelated edits intact. Do not start any workflow, models, subagents, installs, or build. The main terminal controller is still being implemented. Do not inspect anything outside this project. " + prompt,
   {label,provider: label === "Integration review" ? "review" : "worker"})))
phase("Collect evidence")
return jobs.map(([label],i) => ({label, report:reports[i]}))
