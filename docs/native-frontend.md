# Native Codex transcript

The Ultracode launcher can use a separate local build of the Codex terminal client.
The build adds native /effort and /workflows completion, a composer keyword hint, and compact subagent and workflow rows.
It does not replace the system Codex command or modify authentication, execution policy,
or access to existing conversations.

The patch targets openai/codex tag rust-v0.180.0, commit
cc8ab2ea5654c15673ca3095fee461c88429a0c3. The original code is under Apache 2.0.
See native/LICENSE and native/NOTICE. The patch is distributed separately from the
TypeScript workflow runner. No compiled OpenAI binaries are included in the repository.

## Local build

Start from a clean checkout of the stated tag. From its root, run the following with
the path to this repository substituted for /path/to/codex-ultracode.

```bash
git apply --check /path/to/codex-ultracode/native/ultracode.patch
git apply /path/to/codex-ultracode/native/ultracode.patch
cd codex-rs
cargo build -p codex-cli --bin codex
install -Dm755 -s target/debug/codex "$HOME/.local/share/codex-dynamic-workflows/native/bin/codex"
```

Use the upstream pinned Rust toolchain and the matching Codex V8 archive and bindings.
The local 1.98.0 build additionally used native/rust-1.98.patch for two language and
standard library compatibility edits. Keep the matching codex-code-mode-host and
codex-exec-server next to the built client. The launcher checks for the local
~/.local/bin/codex command and requires matching version output before using this client.

## Chat activation and completion

The native launcher uses `--no-daemon` to keep the local workflow mailbox in the same process as the chat. A normal human prompt can activate a workflow for one turn. Backticks, Alt+W and Backspace after the keyword suppress that trigger. The prompt helper reads the project and thread preferences again after compaction. Custom developer instructions keep manual routing.

A detached workflow sends its ID and final state to a private Unix socket. The client checks the saved run, chat, project and revision before accepting the notice as agent mail. The model can then retrieve the result. A wake can consume model usage. It does not type into the prompt. The session must remain open. Clients without the native mailbox use `workflow_status` instead.

For a manual build, install the matching package first. The native binary uses its sibling installation’s `runtime/bin/node` and `dist/turn.js`.

## Behavior

Run `codex-ultra` or `codex-ultra resume` to use this frontend with the dock.
A newer system CLI version causes fallback to the regular client until the patch is rebuilt.
On this installation `bin/codex-default` routes interactive `codex` through the launcher. Use `codex-stock` for the original client. Move the optional native/bin/codex
file aside to disable the customized frontend.

Agent start rows show the resolved model and reasoning effort when provided. Update,
completion, and interruption rows keep the clickable agent identity. Workflow cards
summarize direct codex-workflow ask, run_workflow and workflow_status results. Full
payloads remain available in the transcript. Calls made through a shell or an opaque
JavaScript wrapper have their host tool's normal presentation.
