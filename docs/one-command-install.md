# One-command installation for Codex Ultracode

**Design record · 27 December 2026 · baseline 27cdcd8 · planned, not shipped**

A new user runs one setup command, opens a fresh terminal, types `codex`, and sees both `/effort` and `/workflows` in the slash menu. They can open the dashboard under the conversation and watch five simulated agents finish without a model call. Repeating setup updates or repairs the same installation. No second installer, special launch flag, manual PATH edit or separately installed developer tool is part of the successful path.

## Entry points

Keep the published command for every supported OS with a working npm installation.

```sh
npx -y codex-ultracode@latest setup
```

A shell cannot run a missing `npx`. Provide one equivalent command per shell family on a clean machine. Publish these **only after** the bootstraps and their signed release artifacts pass the matrix below. The following names are proposed release assets.

| Environment | Single entry point |
| --- | --- |
| macOS or Linux without npm | A POSIX shell command that downloads the versioned `setup.sh` to a private temporary directory, verifies its pinned digest and executes it with `sh` |
| Windows without npm | A PowerShell command that downloads versioned `setup.ps1`, checks its pinned digest and publisher, then runs it under the existing execution policy |
| No downloader, blocked scripts or offline deployment | One signed, self-contained per-target installer with the same embedded payload and checks, run with `setup` |

Generate the two copyable bootstrap lines at release time with real immutable URLs and digests. Ship them in the release notes and README. Stop on failed download or verification. Never pipe an unverified response into an interpreter. Support curl or wget on Unix and the platform web client on Windows. The shell, a supported OS/CPU, a writable executable user directory and network access for online setup are environmental requirements. Signing in to Codex remains a user action for live calls. Setup must never request credentials or invoke paid models.

## Why setup needs to change

| Baseline evidence | Result today | Decision |
| --- | --- | --- |
| [npm dispatch](../bin/codex-ultracode.mjs) and [Linux installer](../install.sh) | Native selection depends on a flag or legacy marker and Linux x64 | One installer engine and one feature set. Accept legacy `--native` as an alias |
| [Portable build](../bin/portable.mjs) and [package](../package.json) | Builds locally, depends on host Node and skips the Codex launcher when Codex exists | Build in CI. Always install a managed interactive entry point |
| [Default dispatch](../bin/codex-default) and [launcher](../bin/codex-ultra) | Shell and tmux intercept exact text. Bash 3.2 can fail on empty argument arrays | Replace shell interception with a compiled dispatcher and native commands |
| [Frontend patch](../native/ultracode.patch) | Slash visibility requires both runtime and tmux variables. Panel actions spawn tmux | Render and register commands inside the client on all platforms |
| [Control](../src/cli/control.ts) and [wake](../src/cli/wake.ts) | Unix user and socket checks exclude Windows | Use per-user local transports with the same ownership checks |
| [Portable tests](../tests/portable-install.mjs) and [CI](../.github/workflows/ci.yml) | Three hosted OS jobs and a JSON demo cannot establish interactive parity | Test actual release artifacts in native terminal sessions for each target |

Local reproduction on Apple silicon established that a tmux launcher can open typed commands and complete a demo. It did not add autocomplete. The original `demo --json` suppressed interactive rendering by design. Treat these as separate regression cases.

## Architecture decisions

1. **Share the installer.** Package a small compiled installer and dispatcher per target. Keep the npm entry point dependency-light and compatible with the current Node floor. It selects the verified installer for its own package version and passes structured arguments. Shell bootstraps resolve the same release. An exact npm version must never silently fetch a newer payload. Use one manifest, state format, lock, upgrade path and uninstall procedure.
2. **Own the interactive UI.** Maintain a reproducible patch against a pinned upstream Codex revision. Start from the repo’s 0.180.0 pairing. Build the modified Rust terminal client in CI. Register both commands through its native slash registry and use the same handler for typed text and menu selection. Eliminate the tmux visibility test, popup, shell key rewriting and Unix-only dock script. Enable the UI through a successful local protocol handshake. If it fails, keep the commands visible with a repair diagnostic.
3. **Keep the workflow engine.** Reuse the TypeScript runner, CLI, MCP server and viewer. Add a versioned local service started with the private Node executable. One service per interactive client exchanges bounded, versioned JSON messages over inherited pipes. It reads durable run records and exposes capabilities, list, snapshot, subscribe, start-demo, effort, agent settings and control operations. Include request ID, project, thread, run, event sequence and error code. Reconnect from snapshots after a gap. Render in Rust without scraping terminal output.
4. **Support detached work.** Keep run ownership and control in the runner. Use short private Unix socket paths on macOS/Linux and user-restricted named pipes on Windows. Put Windows pipe creation and ACL checks in a native helper if the JS implementation cannot enforce them. Validate user, project, thread and run before acting. Send only terminal state and run ID for wakeups. Retrieve results from storage, deduplicate notices and recover by polling after disconnect. Closing a panel leaves work running. Never inject text into a draft.
5. **Preserve normal Codex.** Route interactive sessions, positional prompts, resume and fork to the integrated client. Preserve arguments, working directory, profile, permissions, environment and exit status. Route automation, non-TTY calls, login, MCP, exec, review, help and version to the compatible stock CLI by absolute path. Keep `codex-stock` as an escape hatch and `codex-ultra` as an optional compatibility alias. Avoid recursive PATH resolution. Route SDK workers explicitly through [the runner override](../src/runners/codex-sdk.ts). Use a dedicated version diagnostic for installed, stock and integrated builds. Managed updates go through setup.
6. **Preserve preferences.** Integration is available by default. Running parallel agents automatically remains a separate user preference. Preserve the model, effort, agent overrides, auto-compaction, keyword setting and project/session choices. Apply the role defaults below when no explicit selection exists. Preserve sandbox and approval settings. Pass runtime context directly to the client and its children, avoiding launch-time config overrides that force embedded-mode warnings. Test shared-server and isolated sessions explicitly.

## Session defaults installed by the same setup command

**No additional configuration step.** Ship a versioned policy inside every target bundle. The npm, bootstrap, offline, update and repair paths activate the same policy for every managed project. It works with automatic parallelism on or off. A clean install needs no profile selection, model flag, project initialization, separate compaction command or first-run wizard.

| Work | Default model ID | Reasoning |
| --- | --- | --- |
| Planning, task decomposition, architecture choices and explicit decisions between alternatives | `gpt-6.3-astra` | `medium` |
| Building, implementation, code generation, editing, repair and debugging | `gpt-6.2-sol` | `medium` |
| Every other task, including ordinary chat, investigation, testing, verification, review, synthesis, documentation and unclassified work | `gpt-6.2-sol` | `medium` |

### Routing decisions

- Treat the named versions as the initial release pins for the latest supported Astra and Sol families. A release job checks the available stable family versions and medium support, tests the chosen pair and records exact IDs in the signed manifest. Adopt newer compatible family versions through tested updates. Never compare names lexicographically, invent a floating alias or change a running session during an update.
- Use an explicit role field independent of the provider, sandbox, phase label and read/write access. Resolve the role before dispatch. Native plan mode, a dedicated planning request or a decision task uses Astra. For mixed requests, plan or decide with Astra and hand the resulting plan to Sol for execution. Switch back to Sol for ordinary follow-ups. A verification report uses Sol. A separate decision about which remedy to choose uses Astra. Do not route an entire workflow to Astra just because it contains a design phase.
- The interactive composer exposes the next role, model and effort before submission. Map explicit task modes and workflow metadata first. Use a local intent rule for unambiguous planning or decision requests in ordinary chat. Default ambiguous work to Sol and allow a manual override. Avoid an extra paid classification call. Preserve the conversation when switching models. Use the same policy for managed SDK and MCP calls and built-in workflows. Leave independent third-party providers and the explicit stock escape hatch alone.
- Resolve overrides per field. Explicit call or turn settings win over run, session, project, explicit user/profile choices and finally the shipped defaults. Retain the existing call index, label, phase and all-agent specificity within a scope. A main-chat model selection only overrides that chat. Never write a blanket agent model that disables role routing. Preserve user edits on repeated setup. Migrate an old installer default only when the receipt proves ownership. Report conflicting settings and their source.
- Validate both IDs and medium support against the authenticated catalog when available. Offline setup uses release fixtures and defers the account check until sign-in. If a required model is unavailable, explain the blocked role and offer an explicit replacement. Do not silently select another family, change effort or start a paid run.

### Automatic compaction in every managed session

1. Set the requested threshold to **400,000 context tokens** in one shared default. Map it to `model_auto_compact_token_limit = 400000` for the native client and `autoCompactTokens: 400000` for workflow calls. Apply it before the first turn of new, resumed, forked, restored and detached sessions, including agents, retries, repairs and primed contexts. Re-evaluate on model or project changes. This is a per-context threshold, independent of total run usage and output budgets.
2. Prefer a supported active context window with enough room for 400,000 tokens plus the model’s required headroom. Check actual account and client support before requesting a larger window. Do not infer availability from a maximum or enable an experimental feature silently. If the active safe threshold is lower, compact earlier and show the requested and effective limits with the reason. Never claim an exact 400,000-token trigger on an incompatible window.
3. Preserve explicit threshold overrides across model-only changes, session reloads, CLI/MCP replacements and setup updates. Resetting the project threshold returns to the installed default. Keep effective model, effort and threshold in resume/cache identity. Prevent one thread’s temporary settings from leaking to another.
4. Extend `doctor --json`, the settings panel and run metadata to expose requested and resolved model IDs, roles, effort, context capacity, requested and effective compaction limits, override sources and validation status. Distinguish deferred, verified and limited configurations. Never include prompt contents or credentials.

### Baseline checks and implementation changes

| Current evidence | Required change |
| --- | --- |
| [Agent settings](../src/agent-settings.ts) and [Codex SDK](../src/runners/codex-sdk.ts) already default to 400,000. The [launcher](../bin/codex-ultra) passes a project limit via CLI flags | Share the default with the new native client and every managed entry point. Test the active value, including when no launcher environment exists |
| [Read-only providers](../workflows/readonly.config.mjs) and [implementation providers](../workflows/implement.config.mjs) currently use high or xhigh | Derive medium from the shared policy. Preserve independent read-only and write permissions |
| [Ask](../workflows/ask.js), [implement](../workflows/implement.js) and [compose](../src/cli/compose.ts) reuse decision or review providers for other work | Tag individual calls by purpose. Move verification, synthesis, workflow writing and design-mode implementation to Sol unless explicitly deciding or planning |
| [Launcher profile](../bin/codex-ultra.config.toml) and [effort picker](../src/cli/effort.ts) contain high defaults | Align launcher fallback, native client, picker, skills, CLI help, examples and docs with the policy. Remove stale hard-coded high and xhigh recommendations |
| Local catalog observed during planning lists 272,000 default context for Astra and 500,000 for Sol, with an 872,000 maximum reported for both | Both list medium. Validate actual available context at runtime. These observations are local evidence, never hard-coded capacity guarantees |

### Additional release gates

- On every target and entry point, install once into a clean home, open two unrelated projects, restart, resume and fork. Verify the settings without running any configuration command. Test with Ultracode on and off, an existing user profile, and custom `CODEX_HOME`.
- Record fake-runner dispatches for plan → implement → verify → decide → repair → summarize. Expect Astra → Sol → Sol → Astra → Sol → Sol, all medium. Test plain chat, design mode, CLI, dashboard, SDK, MCP, nested agents and detached retries. Fail on a stray high or xhigh default. Confirm model changes never grant extra tools or write access.
- Exercise a deterministic context counter just below, at and above 400,000 with ample headroom. Assert the automatic compaction event and continued conversation, including a second threshold crossing. Repeat with a smaller window, a supported larger window, a missing model and a model switch. Check diagnostics, preserved instructions and no repeated compaction loop. A config-string assertion alone does not establish runtime behavior.
- Extend [compaction tests](../tests/auto-compaction.test.ts) and [settings tests](../tests/agent-settings.test.ts). Test explicit overrides, model-only replacement, reset, update, rollback and uninstall. Require a bounded, separately authorized live compatibility check before release. The existing five tests passed locally using the bundled Bun runtime. They cover configuration and dispatch, leaving the new routing and actual threshold-crossing tests to implement.

## What each release must contain

Build once per release target. The npm package selects one payload rather than downloading every platform. Ship an offline archive containing the same files. Generate a machine-readable lock and signed manifest from actual builds. Every component needs its exact version or commit, target, source, digest, byte count, installed size, license, notice, platform requirements and executable inventory. Fail packaging on missing transitive dependencies or unresolved redistribution terms.

| Group | Required contents and checks |
| --- | --- |
| Bootstrap | Installer, dispatcher, recovery and uninstall entry points, embedded verification trust root, manifest schema and migration versions |
| Codex | Matched stock client, patched client, SDK, exec-server, code-mode host, search tool and all target-specific helpers including Windows sandbox components. Discover companion files from each pinned distribution and test actual launches |
| Engine | Private Node 24 LTS build pinned to an exact tested patch per release, Bun 1.4.0 as the initial [locked baseline](../bin/runtime/package.json), production JS dependency closure including TypeScript, AJV and string-width, compiled CLI and web assets |
| Integration | Workflow scripts and provider configs, both skills, MCP server, status provider, local service, native transport and permissions adapters, viewer, documentation and offline demo fixtures |
| Repository operations | Private Git distribution with worktree, apply, diff and required helpers and libraries. Include its required shell where applicable. Scope helper paths to managed processes. Keep the user's global Git and shell unchanged |
| OS dependencies | Audit linked libraries on clean targets. Bundle redistributable non-system libraries including required TLS and C/C++ runtimes or link them at build time. Resolve certificates through the OS. Record minimum kernel, OS, libc and CPU capabilities in the manifest |
| Build infrastructure only | Pinned Rust toolchain, source patch, V8 archive and bindings, npm build tools, compilers, SDKs and signing tools live in CI. No end-user compilation, npm install in the destination, Homebrew, apt, sudo, tmux or WSL requirement |

Third-party provider clients, customer projects’ build tools and user-defined hooks are outside the default Codex product. Check them only when selected. Bundle everything the shipped Codex workflows invoke, including indirect child processes. Audit with a clean PATH and network disabled after staging. Never install a browser to show the optional viewer. Print its local address when no opener exists.

### Resolve dependencies consistently

Create one managed runtime resolver shared by setup, doctor, CLI, detached children, MCP, implementation workflows and SDK workers. Pass absolute executable paths and argument arrays. Validate bundled paths against the active release and reject unexpected escapes. Preserve explicit user overrides where the command already permits them. Keep implementation workflows on the verified runtime. Use the resolved config home for login diagnostics without reading credentials.

- [Portable startup](../bin/portable-cli.mjs) already sets `BUN_PATH`. [Workflow execution and doctor](../src/cli/commands.ts) force bare `bun` for implementation and probe bare `bun` and `codex`. Replace all three lookups, including checks after a detached restart.
- [Git staging](../src/cli/git-stage.ts) starts Git by name. Resolve private Git and its helper directory for every operation. Smoke-test an isolated repository with no system Git.
- [MCP configuration](../bin/configure.mjs) currently uses bare `node` on Windows. Verify the installed server with a real protocol exchange from an empty working directory and a minimal PATH.
- Inject failing stand-in executables ahead of the managed tools in test environments. Require every bundled path to keep working and the stand-ins to remain unused.

### Required release targets

| OS | Artifacts | Specific checks |
| --- | --- | --- |
| macOS | Intel x64, Apple silicon arm64 | Native CPU detection under Rosetta, signed and notarized nested binaries, quarantine, Terminal, zsh and Bash 3.2, no developer tools |
| Linux glibc | x64, arm64 | Lowest declared glibc and kernel, current Debian/Ubuntu and Fedora family, clean user account without a package manager |
| Linux musl | x64, arm64 | Clean Alpine userspace, native Node, Bun, Git, frontend and helper closure without glibc compatibility packages |
| Windows | x64, ARM64 | Native architecture under emulation, signed EXEs, PowerShell and cmd, ConPTY, locked binaries, ACLs, long paths, Unicode and spaces, no WSL |

Eight independent artifacts cover six OS/CPU combinations. Inspect host architecture and Linux loader independently of the npm process. Use baseline-compatible builds. CI must establish and publish the oldest passing OS and CPU for each target. If a vendor lacks a binary, build from pinned sources in CI or provide a tested equivalent with matching semantics and licensing. Block full release if a target remains incomplete. Reject unknown architecture, unsupported OS or incompatible ABI before changing the machine. Never present an engine-only install as complete.

## Installation transaction

1. **Inventory without mutation.** Resolve the real home, absolute `CODEX_HOME`, shell, executable search order, free space, CPU, OS and existing installations. Exclude temporary npx bins, relative PATH entries and self-references. Classify stock CLI, portable `.portable.json`, legacy installer stock marker, earlier managed release, local tmux workaround, or unknown conflict. Inspect symlinks without following untrusted destinations. Reject conflicting ownership, changed managed files or a different config home with an actionable diagnostic.
2. **Lock and stage.** Use a per-user OS lock and durable transaction journal. Recover incomplete work before starting another operation. Download to an isolated directory, honor system proxy and CA settings, retry transient failures with bounds. Verify signed release metadata, expected version, hash, size and target before extraction. Reject escaping paths, special files and unexpected links. Validate extracted hashes, permissions and executable versions. Separate code from user data.
3. **Prove the candidate.** In a disposable home test the exact installed binaries, SDK resolution, MCP handshake, settings round trip, control transport, viewer assets, Git worktree and five-agent offline demo. Require completed status, five successes and zero failures. Smoke-test the native command registry and UI protocol without authenticating. Fail before touching live files on any error.
4. **Preserve what exists.** Snapshot the previous release pointer, PATH edits, links, skills and owned TOML changes. Keep protected backups on the same volume as each destination. Preserve file modes, ACLs, comments, line endings and unrelated settings. Compare before writing. Do not copy auth files, replace a user-managed MCP server, or edit external package-manager installations. Convert recognized legacy ownership metadata once, retaining an undo record. For the local Mac workaround, recognize the stock symlink, default wrapper and patched launcher only by known chain and fingerprints. Never adopt a lookalike by name.
5. **Activate.** Place immutable versions under a user-owned releases directory. Use a stable dispatcher reading an atomically replaced version file so locked Windows executables can continue running. Pin each live session to its version. Expose a private user bin first via a marked reversible shell initialization block on Unix or a scoped user PATH update with environment notification on Windows. Handle zsh, bash, sh and fish. Preserve other entries and prevent duplicates. Check lookup in fresh shells, including PowerShell and cmd. A system PATH entry, alias or enterprise policy can outrank user PATH. Report the exact conflict and roll back if plain `codex` still resolves elsewhere. Never edit machine-wide settings.
6. **Connect.** Extend [configuration handling](../bin/configure.mjs) to point MCP and status at a stable absolute executable, including Windows. Install both skills with fingerprints. Verify exactly one registration and the active version from a new process. Recheck the stock escape hatch and the unchanged user preferences. Print the installed version, target, resolved command, demo outcome and any sign-in requirement.
7. **Recover and remove.** On error, reverse published changes in journal order and verify the previous command still runs. Retain recovery state if reversal fails. Repeat setup repairs missing owned files and performs an idempotent update. Keep the last healthy version and defer cleanup of active files. Provide `codex-ultracode doctor --json`, `rollback` and `uninstall` locally even without npm or network. Retain the published npx uninstall command. Remove only unchanged owned entries, restore original command resolution, and preserve modified files, auth, unrelated config, history, boards, saved workflows and patches. Report skipped conflicts and support retry.


## Autocomplete and dashboard acceptance contract

**Slash-menu completion is mandatory on every target.** Opening a popup by manually typing an exact command only tests dispatch. Use a single command registry for suggestions, help, parsing, mouse selection and keyboard dispatch. Include stable action IDs, descriptions, aliases, argument types, visibility rules and collision tests. Keep upstream commands selectable. Do not depend on a model request, tmux, an active workflow, or Ultracode being toggled on.

| Test in a fresh interactive `codex` | Required visible behavior |
| --- | --- |
| Type `/` with an empty composer | Both workflow entries appear once with help text, alongside stock commands. Scroll or filter to reach them in a small window |
| Type `/eff` | Highlight `/effort`. Tab completes the token without running it. Enter on the highlighted entry opens the effort picker exactly once |
| Type `/work` | Suggest `/workflows`. Select with arrows and Enter or mouse. The dashboard opens in the same terminal under the chat |
| Type a full command and press Enter | Reach the same action as menu selection. Send no slash text to a model and consume no model credits |
| Type `/ultra` or `$ultra` | Offer the workflow task shortcut or existing skill respectively. Complete the token, preserve arguments and wait for explicit submission. Deduplicate existing skill entries |
| Type `/conf` | Keep stock configuration discoverable. Expose workflow preferences as `/ultracode-config`. Preserve documented legacy `/config` and `/Config` behavior where distinct. Use explicit action IDs and exact-case alias lookup before fuzzy search |
| Type ordinary text containing a slash, paste a path or edit a multiline draft | Avoid unintended dispatch. Escape closes suggestions without losing text. Backspace updates matches. No matches retains stock error handling |
| Resize, switch thread, resume, change model or toggle Ultracode off | No duplicate entries or stale selection. Preserve cursor, focus, thread ownership and history. Repeat with disconnected service and verify repair guidance |

In the picker, test effort changes against the active model’s supported choices, Tab toggle, session-only save, project save and Escape with no writes. In the dock, test keyboard and mouse navigation, opening phase and agent details, model overrides, progress counts, pause, continue, cancel, stop/restart agent and return to chat. Show a compact progress row automatically for a run owned by this thread, with Down and Enter to inspect it. Keep the latest completion for 60 seconds and full history in the dock. Preserve drafts and never show another thread’s work.

**Shell completion is separate.** Generate version-matched scripts for `codex`, `codex-workflow` and `codex-ultracode` from their CLI definitions. Reuse stock `codex completion` for stock flags. Install user-level Bash, zsh, fish and PowerShell integrations through the same transaction. Test prefix, flags, quoting and file paths in fresh shells without network calls. Respect an existing custom completer and policy restrictions, report conflicts and restore original registrations on uninstall. Windows cmd must still support the full in-chat slash menu. Do not claim programmable shell completion in cmd.

## Implementation sequence and exit tests

| Order | Work and repository areas | Evidence required to close |
| --- | --- | --- |
| 1 | Freeze installer state, manifest, session policy, protocol and command registry schemas. Add a shared target resolver and fixture homes in `tests/` | Table-driven tests for eight targets, unsupported hosts, npx temp paths, translated CPUs, duplicate command names and mixed legacy state |
| 2 | Prototype the hardest targets first. Build patched client and helpers on Windows ARM64 and musl ARM64, then the remaining six. Pin upstream source, V8 and toolchain under `native/` | Clean build logs, dependency closure, license review, executable architecture, minimum OS and signed artifact inventory. Any missing essential helper blocks promotion |
| 3 | Add the local service and platform adapters. Update `src/cli/{control,wake,effort,patch,check}.ts`, `src/hooks.ts`, `src/runtime.ts` and SDK dispatch | Exercise ACLs and Unix permissions, denied cross-user and cross-thread actions, stale endpoints, concurrent runs, process-tree cancellation, reconnect and private Git worktree operations |
| 4 | Replace the tmux paths in `native/ultracode.patch` with native UI, registry and local service handlers. Extend `tests/slash-launcher.test.ts` and `tests/launcher.test.ts` | PTY/ConPTY recordings and assertions for every autocomplete row, same-window dashboard, live progress, small terminals and a 202 × 50 terminal. Test without tmux, Bash or extra launcher variables |
| 5 | Implement the shared installer, dispatcher, runtime lock and release builder. Convert `bin/codex-ultracode.mjs`, `bin/portable.mjs` and `install.sh` into migration-compatible entry points. Update `bin/configure.mjs`, package files and locks | Staged npm tarball, bootstrap and offline installer produce identical component versions. No host tool lookup after install. Stock commands and quoted arguments round-trip |
| 6 | Expand `tests/portable-install.mjs` into a lifecycle suite. Test configuration updates, interrupted transactions, rollback and uninstall | Both legacy layouts, local workaround, empty home, existing Codex, spaces, custom home, locked files, modified skills, conflicting PATH, concurrent setup, low disk, corrupt package and network interruption. Compare before/after snapshots and check restart recovery |
| 7 | Extend `.github/workflows/ci.yml` and add a release workflow. Update README, installation guide, native guide, both skills, screenshots and troubleshooting together | All required artifacts and session-default gates tested from the candidate channel. No unverified platform badges or stale instructions requiring separate setup |

### Release gate

- Run typecheck, unit tests, target-specific native tests and existing workflow regressions. Execute the actual packed npm command against a staging registry with npm installed. Independently exercise both Node-free bootstrap families and offline bundles on clean images. Reject a test using the source checkout in place of a release payload.
- Capture terminal frames from the child under test before, during and after the demo. Trigger it with **d** from the dock. Require simulated labeling, Plan 1/1, Review 3/3, Summarize 1/1, five finished agents, zero failures, three review outputs and the pickup reminder discrepancy. Separately test machine-readable JSON with no terminal escapes. Cancel a second run and check for leaked children.
- Exercise a real MCP initialize, tool listing and offline tool call. Confirm that closing a panel leaves work running and a detached completion reaches only the owning chat. Run a separately authorized, capped live-provider smoke test in release CI with a dedicated test account. Never run that test in user setup.
- Test the signed artifacts after download. Record target, versions, hashes, dependency inventory, software bill of materials, provenance, test results, sanitized terminal recordings and rollback results. Require native execution for each target, including ARM64. Missing runners or skipped mandatory tests block release.
- Publish immutable candidate assets first. Verify all eight manifests before promoting the stable bootstrap pointer and npm `latest`. Make each entry point resolve a complete immutable version even during promotion. On failure restore the previous signed pointer and npm tag, retain local rollback and issue a corrected version. Do not rewrite existing releases.


## Review record and remaining proof

Ultracode design run `wf_d9096033-3b6` completed on 27 December 2026. All six real agent calls used GPT-6.3 Astra at medium effort. The phases covered planning, installation constraints, architecture, adversarial release audit, verification and synthesis. Elapsed time was 235.882 seconds with zero agent failures. Reported usage was 526,503 input tokens including 400,403 cached, and 7,297 output tokens. The six-call cap excluded an additional independent coverage pass. The author reviewed the plan against the requested outcomes and included the later autocomplete request separately.

| Review question | Recorded resolution |
| --- | --- |
| How do we handle legacy setup and updates? | Recognize `.ultracode-managed` alongside the stock marker and portable receipt. `update` aliases the same signed setup transaction. Disable independent replacement of the managed client. Keep external stock installations independently managed |
| What runs where? | Versioned JSON Lines over inherited pipes for the UI. Use Unix process groups and Windows Job Objects for attached children. Separate detached controllers survive closing the UI. Test signal forwarding and forced shutdown |
| How broad is Linux support? | Aim for glibc 2.28 as a build target, with separate musl builds. Publish only a floor established for the entire bundle. The current Linux native build’s 2.39 threshold needs explicit regression coverage |
| How are optional providers handled? | Provision supported Gemini and pi adapters and their dependencies from verified target manifests when explicitly selected. Require no manual tool installation. Keep account login separate. No automatic paid requests |
| What proves the user experience? | Show **Run demo** in the dashboard with the **d** shortcut, visible streaming state and a final result. Test a separately labeled, opt-in live run with a cost disclosure. In-chat autocomplete, terminal rendering, shell completion and real-provider behavior each require separate evidence |

This record defines implementation and release criteria. It does not certify any release artifact. The highest-risk proofs are Windows ARM64 and musl helper availability, redistribution clearance, OS signing, migration without PATH conflicts and native menu behavior across upstream revisions. Resolve these through the specified build and acceptance gates before advertising support.


## Implementation record for 0.2.0-rc.1

The sections above remain the release criteria. [Candidate installation](installation.md) describes the implemented path. Work was done in isolated copies to protect the original working tree and the existing unmanaged installation.

| Ultracode run | Outcome and follow-up |
| --- | --- |
| `wf_32300aae-04b` | Approved policy changes. Planning and decision calls use Astra medium. Implementation, review and general calls use Sol medium. Project compaction survives model-only replacements. |
| `wf_abc6c4de-996` | Review withheld approval. Connected the launcher to the native client through CODEX_ULTRA_WORKFLOW, corrected the terminal expectations, and exercised the built client on macOS. |
| `wf_9865a0f3-fa7` | Review withheld approval because the portable mailbox lacked a production receiver. Added the Windows client bridge and checked the Node receiver as a subprocess. Native Windows testing remains open. |

### Decisions made while building

- Use a private Node launcher and a patched Codex 0.180.0 client. The native composer owns slash completion and temporarily hands the terminal to the dashboard. It preserves the chat draft. The dashboard is a separate view in the same terminal.
- Keep the old client available via codex-stock. Keep independent existing checkouts intact. Refuse unmanaged conflicts instead of guessing which files to replace.
- Use a private runtime per target. Verify signed release metadata in the npm path. Keep release credentials and external publication separate from the development build.
- Use explicit built-in workflow choices and native Plan mode plus leading planning/decision phrases. Fully general prompt classification, mixed-turn handoff and pre-submit role previews remain open.
- Keep explicit user preferences. Report cached model limits in doctor. The local default windows of 272,000 for Astra and 500,000 for Sol yield estimated thresholds of 244,800 and 400,000 under the pinned client's 90% cap. Live model access, actual threshold crossings, and every override combination remain unverified.

### Local checks and outstanding gates

The Apple Silicon candidate is an ad hoc local development build. Its receipt identifies the compiled patch. The working patch adds a subsequent Windows-only correction to the socket check and Node executable path. Rebuild from the final source before release.

Type checking, the unit suite, npm package lifecycle tests and an isolated Apple Silicon terminal demo were exercised. The package lifecycle test uses development mode. Signed download tests use a temporary key and a mocked response. HTML captures contain terminal text from a simulated run. They do not establish how a separate pre-existing chat rendered.

Remaining gates include Windows ConPTY, actual runner builds for the other seven targets, signing and distribution checks, automatic migration of legacy installations, authenticated role changes and context limits, optional providers, and the complete rollback and shell compatibility matrix. Do not promote this candidate to latest based on local checks alone.
