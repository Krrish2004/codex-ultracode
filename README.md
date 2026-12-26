# Codex Ultracode

Codex Ultracode adds parallel planning, investigation, and verification to Codex. Ask a question
from your Codex session or run a TypeScript or JavaScript workflow from the command line. Follow
agents as they work in a terminal panel or a local web viewer. Custom workflows can use OpenAI
Codex, Gemini CLI, and pi within the same run.

## Install

The installer supports x86-64 Ubuntu and Debian. It sets up Node.js, Bun, and Codex if needed.
Installing a missing tmux uses `sudo apt`.

```bash
curl -fsSL https://raw.githubusercontent.com/Krrish2004/codex-ultracode/main/install.sh | bash
```

Open a new terminal and run `codex`. Use `codex login` if this PC is not signed in.
Repeat the install command to update. To uninstall a default installation,
run `~/.local/share/codex-dynamic-workflows/install.sh --uninstall`.
See the [installation guide](docs/installation.md) for full setup and troubleshooting.

![Workflow inspector with simulated data](docs/images/workflow.png)

## Try it

Run the offline demo to watch five simulated agents in the terminal.

```bash
codex-workflow demo --tui
```

Start `codex` in your project. Type **ultracode** anywhere in a request for one parallel run.
Use **Alt+W** to ignore the keyword for that prompt.

| In Codex | What it does |
| --- | --- |
| `/effort` | Press Tab to toggle Ultracode. Use the arrows for main model effort on the native frontend. Press Enter to save or s for this session. |
| `/workflows` | Open the live panel. Click a phase or agent, or use the arrow keys and Enter. |
| `/config` | Set the keyword trigger and workflow size. |
| `m` in the panel | Choose model and effort for all agents, a phase, or one agent. |

To verify two real agents and pause/resume without sending your project files, run
`codex-workflow self-test --live`. This uses your Codex quota.

You can also ask a one-off question from the terminal.

```bash
codex-workflow ask --mode ultra --tui -- "Trace how retries propagate through this project."
```

The question runs with read-only agents and counts toward your Codex usage.

Automatic compaction defaults to 400,000 tokens, subject to the model context limit. [Change the threshold](docs/ultracode.md#automatic-context-compaction).

## Documentation

- [Ultracode guide](docs/ultracode.md) for keyboard controls, parallel planning, and reviewed patches.
- [Workflow authoring](docs/authoring.md) for scripting agents, dependencies, and structured output.
- [CLI and API reference](docs/reference.md) for commands, replay, the viewer, and library use.
- [Provider config](docs/reference.md#provider-config) for routing agents across backends and models.

Based on [six-ddc/codex-dynamic-workflows](https://github.com/six-ddc/codex-dynamic-workflows)
under the [MIT license](LICENSE).
