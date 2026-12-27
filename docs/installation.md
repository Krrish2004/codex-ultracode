# Install Codex Ultracode

## Portable setup

Install Node.js 22.13 or later with npm, then run this command in PowerShell, Command Prompt, or a Unix shell.

```sh
npx -y --allow-remote=root https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main setup
```

This command installs the GitHub main branch. npm 12 requires `--allow-remote=root` to fetch the archive. The flag applies only to this command. The public npm release 0.1.0 has the older Linux-only installer.

The package carries TypeScript and viewer sources plus dependency locks. Setup uses npm to install build dependencies, compiles the CLI and viewer locally, and selects a prebuilt Bun runtime and Codex CLI for your operating system and CPU. It needs registry access. It does not compile Bun or Codex from Rust source. From a source checkout, run `node bin/codex-ultracode.mjs setup` with Node and npm installed.

| Platform | CPU | Portable setup |
| --- | --- | --- |
| Windows | x64, ARM64 | Native Node and Bun, .cmd launchers, direct Node MCP startup |
| macOS | Intel, Apple silicon | Shell launchers and MCP |
| Linux | x64, ARM64 | glibc or musl Bun build and shell launchers |

Open a fresh Codex chat and type `$ultracode` followed by your request. The portable install keeps an existing Codex command. If none was found it provides one beside `codex-workflow`. To use the commands by name, include `~/.local/bin` on PATH. In PowerShell you can run `& "$HOME/.local/bin/codex-workflow.cmd" demo --json` directly. In a Unix shell run `"$HOME/.local/bin/codex-workflow" demo --json`. No shell profile changes are required for MCP.

Portable setup does not install the custom Codex terminal frontend. Windows lacks the Unix socket controls for pause, resume and cancellation. Git worktree and patch features that require Unix permissions may also be unavailable there. Use the offline demo to check the installation without spending model credits.

## Optional native terminal on x86-64 Ubuntu or Debian

On a fresh installation, use `npx -y --allow-remote=root https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main setup --native` for the tmux launcher and native terminal enhancements. Uninstall the portable edition first if switching. Without Node.js, the standalone Linux installer can bootstrap its own runtimes.

```bash
curl -fsSL https://raw.githubusercontent.com/Krrish2004/codex-ultracode/main/install.sh | bash
```

This Linux installer needs Bash, curl, flock, tar, dpkg, access to GitHub and npm, and about 4 GB free. It may ask for sudo to install tmux or OpenSSL. Open a new terminal and run `codex`. Sign in on first use.

- Type `/effort`, press **Tab**, then **s** to enable Ultracode for this session or **Enter** to
  save the project preference. Use ←/→ or the mouse to adjust main model effort on the native client. The standalone editor controls workflow defaults.
- For a single request, include `ultracode` in your prompt. **Alt+W** ignores it for this turn.
- Open `/workflows` to inspect active and saved runs. Use **Esc** to return to chat.
- Open `/config` to change workflow preferences, or `/Config` for Codex preferences.
- Press **m** inside the panel to select a model and effort for all agents, an individual
  call, a phase, or a label. Rules apply to future workflow runs.

## Verify

```bash
codex --version
codex mcp get codex-workflow
codex-workflow demo --json
```

The installer already runs the offline demo in an isolated data directory. It uses five
simulated agents and needs no login. For an optional live check after signing in, run:

```bash
codex-workflow self-test --live
```

This spends Codex usage on two arithmetic prompts. It verifies two distinct sessions,
concurrent execution, pause, and continue. It runs outside your project with a temporary
home and the bundled read-only configuration. It uses API key authentication or a temporary
private copy of the Codex file credential, then removes the test directory. It does not
verify access to your repository. If a project run is denied, review the requested data
and permissions. An offline demo does not establish that a live run succeeded.

## Updates and removal

Run the same installation command to update. Finish any active workflows before updating.
The installer stages and checks a fresh build before replacing the previous application.
Existing Codex login, unrelated TOML settings and workflow history are preserved.
Conflicting registrations are reported instead of silently replacing a different server or footer.
Use the same CODEX_HOME for setup, updates and uninstall. Run

```sh
npx -y --allow-remote=root https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main uninstall
```

The portable installer checks its command and skill files before replacing or removing them. Move conflicting files aside and retry. It leaves workflow history and unrelated Codex settings in place. The native installer saves originals under `~/.local/share/codex-ultracode-installer/original` and restores them on removal. Without npm, remove the native edition with `~/.local/share/codex-dynamic-workflows/install.sh --uninstall`.

## Native installation layout

| Location | Contents |
| --- | --- |
| `~/.local/bin` | codex, codex-stock, codex-workflow and codex-ultra |
| `~/.local/share/codex-dynamic-workflows` | Built application, pinned Node and Bun runtimes, docs, skills and optional native frontend |
| `~/.codex` or CODEX_HOME | MCP registration, native status line selection and two skill links |
| `~/.codex-workflow` | Project preferences, journals and run records |

Interactive `codex` opens the integrated client. `codex-stock` runs the original client.
Noninteractive commands, remote sessions, managed worktrees and services use the stock CLI.
A fresh PC gets Codex 0.180.0. If your existing Codex version differs, the launcher keeps
your version. Native transcript cards and command discovery require the matching custom
frontend and glibc 2.39 or later. On older distributions that can run the pinned Node and
Bun versions, the launcher can still recognize fully typed commands. Use
`codex-workflow effort` or `codex-workflow tui` directly if your terminal uses a different prompt.

If `command -v codex` does not print `~/.local/bin/codex` under your home directory, put
`export PATH="$HOME/.local/bin:$PATH"` after any other PATH setup in your shell profile.
The installer configures Bash and existing Zsh startup files. If a custom developer prompt
prevents automatic routing, use the explicit `$ultracode` skill. See the
[native frontend notes](native-frontend.md) and [workflow guide](ultracode.md).
