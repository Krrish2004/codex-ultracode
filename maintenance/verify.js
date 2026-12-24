export const meta = {
  name: "verify-terminal",
  description: "Build the CLI, then check the types, workflow tests and launchers concurrently.",
  phases: [{title:"Compile"},{title:"Parallel checks"},{title:"Review results"}],
}
const { execFile } = await import('node:child_process')
const { promisify } = await import('node:util')
const exec = promisify(execFile)
const env = {...process.env}
for (const key of ['CODEX_WORKFLOW_HOME','CODEX_WORKFLOW_FAKE_AGENT','RUN_CODEX_SDK_LIVE','RUN_GEMINI_CLI_LIVE','RUN_PI_CLI_LIVE']) delete env[key]
async function check(label, bin, argv) {
  log('Started ' + label)
  try {
    const result = await exec(bin, argv, {env,maxBuffer:8388608,timeout:120000})
    log('Passed ' + label)
    return {label,ok:true,summary:result.stdout.trim().split('\n').slice(-8).join('\n')}
  } catch (error) {
    log('Failed ' + label + ' ' + String(error.stdout || error.message).slice(-1400))
    return {label,ok:false,summary:String(error.stdout || error.message).slice(-2000)}
  }
}
phase('Compile')
if (!(await check('Build','npm',['run','build'])).ok) throw new Error('Build failed, see logs')
phase('Parallel checks')
const results = await parallel([
  () => check('Types','npm',['run','typecheck']),
  () => check('Test suite','npm',['run','test:unit']),
  () => check('Launcher syntax','bash',['-n','bin/codex-ultra']),
  () => check('Validate demo','node',['dist/cli.js','validate','workflows/demo.js']),
  () => check('Validate ask','node',['dist/cli.js','validate','workflows/ask.js']),
])
phase('Review results')
if (results.some(r => !r?.ok)) throw new Error(JSON.stringify(results.filter(r=>!r?.ok)))
return results
