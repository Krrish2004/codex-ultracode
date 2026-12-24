export const meta = {
  name: 'workflow-followups',
  description: 'Close verifier, nested budget, and terminal parity gaps in parallel.',
  phases: [{ title: 'Independent fixes' }],
}

phase('Independent fixes')

const shared = 'Use the current working directory as the project root. You are not alone in the codebase. Edit only the files you own and preserve changes by other agents. Stay in this project. Write regression tests first and run targeted tests using node --import tsx --test --test-isolation=none. Do not build, install, start another workflow, invoke models, or launch other agents. Review your own changes and report the tests run, results, and any gaps concisely.'

const jobs = [
  {
    label: 'Verifier gaps',
    provider: 'worker',
    model: 'gpt-6.2-sol',
    task: 'Own only workflows/ask.js and tests/adaptive.test.ts. Address verification defects identified in review. parseReview must treat null, arrays, invalid or adversarial JSON, and fenced malformed JSON as unverified. Refuse synthesis if no investigation or repair produced evidence. Preserve old array plans, guidance, and existing tests. Cover the failures with targeted tests.',
  },
  {
    label: 'Nested budget',
    provider: 'worker',
    model: 'gpt-6.2-sol',
    task: 'Own only src/runtime.ts and tests/nested-budget.test.ts. Parent and nested workflows share a budget, but a nested child currently sees spent 0 on entry even after the parent spent 6. Pass current budget state into each Bun child initialization. Verify total, spent, and remaining across nested and parallel nested starts with offline tests. Preserve the existing budget gates, controls, and unrelated runtime work.',
  },
  {
    label: 'Terminal recovery',
    provider: 'design',
    model: 'gpt-6.3-astra',
    task: 'Own only src/cli/terminal.ts, src/cli/terminal-view.ts, and tests/terminal.test.ts. Implement the identified terminal gaps. While a run is live, prevent x or r on an inactive child from falling through to whole-run cancellation. Make control confirmation scope explicit. Add previous and next agent detail navigation with [ and ] and a visible hint. Include non-intrusive terminal notices when any monitored run finishes or fails. Keep shortcuts distinct and preserve current features including save and F8 agent sizing.',
  },
]

return await parallel(jobs.map(({ task, ...options }) => () => agent(`${shared}\n\n${task}`, options)))
