const base = {backend:"codex", model:"gpt-6.3-astra", reasoning:"xhigh", approval:"never", networkAccess:false, webSearch:false}
export default { providers: {
  designer: {...base, sandbox:"workspace-write"},
  review: {...base, sandbox:"read-only"},
}, default:"review" }
