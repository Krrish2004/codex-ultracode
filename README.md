# Codex Ultracode

[![CI](https://github.com/Krrish2004/codex-ultracode/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Krrish2004/codex-ultracode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-46b99a)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-33465c)](docs/installation.md)

**Run parallel agents from your usual Codex prompt.** Give Codex a task, inspect each agent’s evidence as it arrives, and get one answer with any unresolved questions called out.

[Watch the demo](#watch-the-demo) · [Controls](#controls) · [Screenshots](#inside-a-run) · [Documentation](#documentation)

## Install

With **Node.js 22.13+ and npm** on Windows, macOS or Linux (x64 or ARM64), run

```sh
npx -y --package=https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main codex-ultracode setup
```

Setup builds the CLI and web viewer on your machine, installs the matching Bun runtime, checks a five-agent offline demo, and registers both skills and the MCP server. Open a new Codex chat and use `$ultracode` followed by your task. If you need to sign in, run `codex login`. Terminal commands live in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows).

Repeat the command to update. Remove the integration with `npx -y --package=https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main codex-ultracode uninstall`. [Installation details and platform limits](docs/installation.md)

**Optional native terminal integration** on x86-64 Ubuntu or Debian uses `npx -y --package=https://codeload.github.com/Krrish2004/codex-ultracode/tar.gz/main codex-ultracode setup --native` on a fresh install. The integrated panels, slash commands and keyboard shortcuts shown below require this launcher. Existing native installs keep their launcher when updated.

## Watch the demo

[![Recorded terminal demo of a simulated workflow](docs/media/demo.gif)](https://raw.githubusercontent.com/Krrish2004/codex-ultracode/main/docs/media/demo.mp4)

[Download MP4](https://raw.githubusercontent.com/Krrish2004/codex-ultracode/main/docs/media/demo.mp4) · [View the recording on GitHub](docs/media/demo.mp4)

Try the five-agent simulation on your machine without using model credits.

```bash
codex-workflow demo --tui
```

## Your first workflow

Type a request like this in Codex.

> $ultracode Trace how a failed request is retried. Have one agent follow the client, another check the server, and a reviewer verify both against the tests. Cite the files and flag anything uncertain.

![Plan the task, investigate in parallel, verify the evidence and synthesize one answer](docs/images/pipeline.svg)

The built-in investigation runs read-only. Independent steps can start as soon as their inputs are ready. Reviewers can request follow-ups within the call limit. The default cap is six calls. Live requests count toward your Codex usage.

In the native terminal, a finished background workflow can wake its own chat while you leave a draft in the prompt. The launcher checks the saved run before delivering the notice. Keep the session open. See [workflow hooks](docs/hooks.md) for optional approval and notification commands.

## Controls

| In Codex | Action |
| --- | --- |
| `ultracode` in a prompt | Request parallel work for this turn. Use backticks for a literal mention. **Alt+W** or **Backspace** after the keyword skips it for one prompt. |
| `/effort` | Adjust the main model’s reasoning level on the native client. **Tab** toggles Ultracode independently. **s** applies to this session. **Enter** saves the selection. |
| **↓** then **Enter** | With an empty prompt, select the workflow below it and open that run. **↑** or **Esc** returns to the prompt. Requires the native client. |
| `/workflows` | Open this chat’s panel under the conversation. Click a phase or agent, or use the arrows and **Enter**. **Esc** goes back. |
| `/config` | Set the keyword trigger and workflow size. Use `/Config` for native Codex preferences. |
| **m** in the panel | Set model and effort for all workflow agents, a phase, a label or one call. |
| **p** · **f** · **s** | Pause or continue dispatch, filter agents, or save a completed workflow. |

Workflow progress belongs to the Codex thread. Two chats in the same directory show separate runs, including recently completed or cancelled runs. Resume a thread to see its history. For older runs without a thread ID, use `codex-workflow tui` from a standalone shell.

## Inside a run

![Workflow agent list and timing](docs/images/agents.png)

Open an agent to see its prompt, recent activity and result. Scroll with the mouse wheel or **j/k**. Press **Enter** to expand the details.

![Agent details](docs/images/details.png)

### Choose how much work to delegate

![Effort controls and the Ultracode toggle](docs/images/effort.png)

Screenshots and the recording use offline examples. The main agent can also [assign models and effort programmatically](docs/ultracode.md#choose-models-and-reasoning-effort). Automatic context compaction defaults to **400,000 tokens**, subject to the model’s effective context limit. [Change the threshold](docs/ultracode.md#automatic-context-compaction).

## Verify a live installation

After signing in, run `codex-workflow self-test --live` to verify two concurrent Codex sessions and pause/resume. It uses synthetic arithmetic prompts in a temporary workspace and consumes Codex usage.

## Documentation

- [Installation, updates and removal](docs/installation.md)
- [Ultracode guide](docs/ultracode.md) · [Native chat integration](docs/native-frontend.md)
- [Workflow authoring and examples](docs/authoring.md) · [CLI and library reference](docs/reference.md)
- [Provider configuration](docs/reference.md#provider-config) for Codex, Gemini CLI and pi
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Based on [six-ddc/codex-dynamic-workflows](https://github.com/six-ddc/codex-dynamic-workflows) under the [MIT license](LICENSE). The optional Codex frontend uses [Apache 2.0](native/LICENSE) with [upstream notices](native/NOTICE).
