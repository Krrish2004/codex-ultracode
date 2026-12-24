const base={backend:"codex",approval:"never",networkAccess:false,webSearch:false}
export default {providers:{
  worker:{...base,model:"gpt-6.2-sol",reasoning:"high",sandbox:"workspace-write"},
  design:{...base,model:"gpt-6.3-astra",reasoning:"xhigh",sandbox:"workspace-write"},
  review:{...base,model:"gpt-6.3-astra",reasoning:"xhigh",sandbox:"read-only"},
},default:"review"}
