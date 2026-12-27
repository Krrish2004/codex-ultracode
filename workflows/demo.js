export const meta = {
  name: 'demo',
  description: 'Offline demo with simulated agents preparing a book exchange launch.',
  phases: [{ title: 'Plan' }, { title: 'Review' }, { title: 'Summarize' }],
}

if (process.env.CODEX_WORKFLOW_FAKE_AGENT !== '1') {
  throw new Error('The demo runs offline only. Use codex-workflow demo.')
}

function simulate(label, prompt, demoResult, model = "gpt-6.2-sol") {
  return agent(prompt, { label, model, agentType: 'book-exchange-demo', demoResult })
}

phase('Plan')
log('Offline demo. All agents and records are simulated.')
const plan = await simulate('Scope the launch',
  'What should we check before opening a neighborhood book exchange?',
  'Follow one book from search to reservation to pickup. Check how the exchange handles two requests for the last copy.', 'gpt-6.3-astra')
if (!plan) throw new Error('The simulated planning step failed.')

phase('Review')
const checks = [
  ['Catalog', 'Find The Secret Garden by author.',
    'Searching for Frances Hodgson Burnett returns The Secret Garden. One copy is available.'],
  ['Reservations', 'Two readers request the last copy. Who gets the book?',
    'The first request holds the book for Ana. Ravi joins the waitlist and receives no pickup code.'],
  ['Pickup', 'Compare the reservation window with the pickup reminder.',
    'The reservation says Saturday at 10 am. The reminder says 11 am. Use the reservation time in both messages.'],
]
const reports = await parallel(checks.map(check => () => simulate(...check)))
if (reports.some(report => !report)) throw new Error('A simulated review failed.')

phase('Summarize')
const summary = await simulate('Prepare checklist',
  'Use these reports to decide whether the exchange is ready to open.\n' + reports.join('\n'),
  'Fix the pickup reminder before launch. The catalog and reservation checks passed.')
if (!summary) throw new Error('The simulated summary failed.')
return { summary, checks: reports }
