# Install Codex Ultracode

On x86-64 Ubuntu 24.04 or Debian 13 with Node.js 22.13 or later, run the npm installer as your normal user.

```bash
npx -y codex-ultracode@latest setup
```

This uses the CLI, viewer and dependency lock from the selected npm release. Repeat the command to update. Use `npx -y codex-ultracode@latest uninstall` to remove the integration. Running `npx -y codex-ultracode@latest --help` leaves your settings unchanged.

Without Node.js, use the standalone installer.

```bash
curl -fsSL https://raw.githubusercontent.com/Krrish2004/codex-ultracode/main/install.sh | bash
```

No GitHub login, clone, system Node installation or Rust build is required. The command runs
the public installer from the main branch. [Review the installer](../install.sh) if you prefer
to download it first. You need Bash, curl, standard Linux utilities (including flock, tar and
dpkg), network access to GitHub and npm, and about 4 GB free during setup. If tmux or OpenSSL
is missing, the installer uses apt and may ask for your sudo password.

Open a new terminal to pick up PATH changes. If you have not authenticated on this PC, run
`codex login`. Open your project folder and run `codex`. For an existing conversation use
`codex resume`. The installer does not transfer credentials or projects between machines.

## Start here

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
The installer records original files in `~/.local/share/codex-ultracode-installer/original`.
Keep this directory until you uninstall.

```bash
~/.local/share/codex-dynamic-workflows/install.sh --uninstall
```

The uninstaller restores saved commands and skills, removes its own configuration entries and
PATH lines, and retains your conversations and workflow records. Restart the shell afterwards.
If you set CODEX_HOME when installing, use the same value when updating or removing.

## What runs where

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
