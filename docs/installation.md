# Install Codex Ultracode

## Release candidate

Version 0.2.0-rc.1 targets Apple Silicon only. The other platform commands describe future builds. The plain `codex` integration requires the patched client from a matching archive. The published 0.1.1 installer and legacy `install.sh` have different capabilities. Do not use either to verify this candidate.

From an extracted archive you trust, run **one** command in its root.

| Environment | Command |
| --- | --- |
| macOS or Linux | `./setup` |
| Windows PowerShell | `.\setup.cmd` |

Setup runs the bundled Node, validates the stock client and a five-agent simulation, registers the workflow MCP server and skills, and creates a managed command directory. The bundle contains the patched and stock clients, execution helper, Git, Bun, Node, workflow code and web viewer. No tmux, separate runtime installation or login is required for the offline demo. Local archives and their SHA-256 files are for testing. A checksum alone does not establish who produced an archive.

Setup needs an executable user directory, space for staging plus a backup, and permission to edit user shell profiles. It preserves a pre-existing command in `~/.local/bin`. Profile blocks prioritize the managed commands in new Bash, Zsh and Fish sessions. Windows uses the user PATH and PowerShell profiles. Check for aliases, earlier system PATH entries and restricted shell profiles if another client launches. Shell completions and in-chat slash completion are separate.

Setup stops at an unmanaged checkout in `~/.local/share/codex-dynamic-workflows`, conflicting skills, or modified managed files. Preserve that installation and use an isolated account for testing. Automatic migration of arbitrary Git checkouts is unsupported.

## Verify

Open a new terminal. Run `codex-ultracode doctor --json` and check the executable paths and versions. Run `codex-workflow agents compact` from the desired project. Then launch `codex`.

1. Type `/eff` and press Tab. Enter opens the picker and Esc dismisses it.
2. Complete `/workflows`, press Enter and then **d**. Inspect the simulated agents. Press **q** to return to the chat. Reopen the dashboard to inspect the saved run.
3. Use `codex login` when ready for live models. Use `codex-stock` for the original client. Noninteractive utility commands pass through to stock Codex.

Managed interactive sessions request compaction at 400,000 tokens by default. Explicit settings take precedence. Codex 0.180.0 caps the threshold at 90% of the active window. Doctor estimates this from the local catalog when available. A different profile or window can change the actual limit. The cached model check is offline and cannot establish live availability.

The shipped pins are `gpt-6.3-astra` for planning and decisions and `gpt-6.2-sol` for other work, both medium. Native routing uses Plan mode and selected leading phrases such as “plan ” or “decide ” when using the managed default. Use Plan mode for ambiguous requests. An explicit chat model or profile can disable automatic model selection. Workflow agents resolve their own settings. See the [design and remaining release gates](one-command-install.md).

## Updates and removal

Run setup from a newer verified archive to update. Keep the original CODEX_HOME. Close running clients first. `codex-ultracode rollback` restores the preceding compatible managed payload. `codex-ultracode uninstall` removes the managed installation, its profile blocks, and matching integration entries. Keep backups of personal configurations.

## Release engineering

Build each target with the manual Native release candidates workflow. For a local build use `npm ci --ignore-scripts`, `python3 native/build-native.py` and `npm run bundle` with the target prerequisites in the workflow. Windows also needs the workflow shim. Musl requires a matching Git distribution in ULTRACODE_GIT_DIR and an appropriate Node runtime. Check the target receipt and run the packaged installer in a clean account before distribution.

The matrix targets macOS, Windows and Linux (glibc and musl), each on x64 and ARM64. A listed job does not establish platform support. Native Windows terminal behavior and the other non-Apple-Silicon builds still need verification.

After all eight archives pass, the release maintainer can run `node maintenance/sign-release.mjs` with ULTRACODE_SIGNING_KEY_FILE pointing to an external Ed25519 key. Generate standalone setup commands with `node maintenance/bootstrap.mjs`. Verify that the npm package carries the matching release index and that the versioned release assets are available before publishing. The intended npm entry point is `npx -y codex-ultracode@latest setup` with Node 22.13+ and npm. It verifies a version-specific signed archive before extraction. Source packages without a signed index fail closed. CODEX_ULTRA_DEVELOPMENT=1 is for installer tests and omits the native client.

For a single tested prerelease target, run `node maintenance/sign-release.mjs darwin-arm64`. This mode requires an rc version and uses a one-time in-memory signing key if no external key is configured. The npm artifact carries the verification key. The standalone checksum and index from the same download location do not independently authenticate one another. Stable builds still require the full matrix and an external key.
