# Security

Please [report a vulnerability privately](https://github.com/Krrish2004/codex-ultracode/security/advisories/new).
Include the affected version or commit, platform, a minimal reproduction with synthetic data,
expected outcome, and observed impact. Remove credentials, session contents and private code.

## Execution boundaries

- Custom workflow scripts and provider configuration execute locally. Review them before use.
  The optional strict validator supports replay and does not isolate hostile code.
- The bundled investigation limits agents to read-only access. A live model can receive project
  information in prompts and file reads. Use `codex-workflow demo --json` for offline evaluation.
- Implementation checks run on your host. Review commands and generated patches before applying them.
- Keep the MCP server's default permissions unless you need the wider capabilities described in
  [the MCP guide](docs/ultracode.md#use-it-over-mcp).
- Treat workflow history and journals as private. They may contain prompts, code and responses.

Review [install.sh](install.sh) before running it. For an auditable setup, check out a reviewed
commit and run `bash install.sh --local` from its root. Runtime archives are checked against
pinned digests and JavaScript dependencies are resolved from the lockfile.
