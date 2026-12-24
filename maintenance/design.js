export const meta = {name:"terminal-design", description:"Parallel terminal design and product decisions.", phases:[{title:"Design and decisions"}]}
phase("Design and decisions")
const tasks = [
  ["Terminal design", "Improve the actual presentation in src/cli/terminal-view.ts only. Preserve public APIs and tests, and current labels for controls, title Codex  /  Workflows, no new required fields. Improve the visual polish, typography within a terminal, useful compact first-run history and navigation, clear Ultracode state, phase overview with agent progress, details, helpful keyboard controls on narrow and wide terminals. Draw from a warm terracotta and teal terminal palette and the existing design, no logos or imitation branding. Read tests/terminal.test.ts. Test via node_modules/.bin/tsx --test tests/terminal.test.ts. I am writing src/cli/terminal.ts and watching for your changes. No builds."],
  ["Product decisions", "Read only. Evaluate the interaction design of the new codex-ultra launcher, tui and ask workflow. Recommend up to 3 concrete high-impact design decisions or necessary corrections for a useful in-terminal experience. Focus on behavior and defaults. Do not edit anything."]
]
return await parallel(tasks.map(([label,text],index)=>()=>agent(
  'Work with the existing project in the current directory. Do not start workflows or agents. Do not edit other files or revert other changes. Do not send anything externally. '+text,
  {label,provider:index?'review':'designer'})))
