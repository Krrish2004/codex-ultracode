export const meta = {name:'terminal-regressions', description:'Fix two independent regression cases.',phases:[{title:'Parallel regression tests'}]}
phase('Parallel regression tests')
const jobs=[
  ["Preserve results", "Handle duplicate parallel calls with the same cache key returning different results. Add regression tests in tests/snapshot.test.ts. Own only src/cli/snapshot.ts, src/run-store.ts, tests/snapshot.test.ts. Do not change observeCall signature. Persist compact historical result overrides only for collisions (account for concurrency order); avoid extra copies of ordinary results. Test with node_modules/.bin/tsx --test tests/snapshot.test.ts."],
  ["Keyboard integration", "Add tests/terminal-pty.test.ts only. Test the real built node dist/cli.js tui through util-linux script -qefc (skip if unavailable), temp cwd and CODEX_WORKFLOW_HOME and CODEX_WORKFLOW_FAKE_AGENT=1. Verify F7 toggles, keyboard-driven fake ask or offline demo, basic navigation and close/terminal cleanup. No file changes elsewhere. Allow for UI copy edits. Run the test locally, fix any issues within the test."],
]
return await parallel(jobs.map(([label,task])=>()=>agent(
  "You are working in a shared local CLI repository. Do not revert changes, start workflows or subagents or contact any model. Do not build or install, work only in your files. Return concise summary of results. "+task,
  {label,provider:"worker",model:"gpt-6.2-sol"})))
