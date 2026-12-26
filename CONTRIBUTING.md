# Contributing to Codex Ultracode

Use a separate branch and a disposable project for experiments. Read
[CLAUDE.md](CLAUDE.md) for the runtime architecture and [the authoring guide](docs/authoring.md)
for the workflow contract. For security issues use [private reporting](SECURITY.md).

## Local setup

Use Node 24, npm, Bun and tmux. On Linux the PTY tests use the util-linux `script` executable.

```bash
git clone https://github.com/Krrish2004/codex-ultracode.git
cd codex-ultracode
npm ci --ignore-scripts
npm run build
node dist/cli.js demo --json
```

The demo runs five simulated agents. Set `CODEX_WORKFLOW_HOME` to a temporary directory to
keep development runs separate from normal history. Use `node dist/cli.js` to exercise your
checkout. A globally installed `codex-workflow` may refer to another build.

## Before opening a pull request

```bash
npm run typecheck
npm test
git diff --check
```

Include the commands you ran and their results. For UI changes include a terminal capture and
check narrow layouts, cancellation and terminal restoration. For scheduling changes exercise
both fresh and resumed work. Avoid private prompts, credentials and local machine paths in
fixtures. Label simulated results. The default suite skips live-provider calls.

## Documentation assets

The README diagram is a projection of [Sculta geometry](docs/images/workflow.sculta).
With Sculta and Node installed, regenerate it with `node render.mjs` from `docs/images`.
The screenshots and demo use offline examples. Keep terminal text readable at README width.
