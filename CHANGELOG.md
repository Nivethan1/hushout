# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.2]: 2026-12-17

### Security
Found in a second, independent session with GPT-6.3 Astra (in OpenAI Codex), reproduced on 0.5.1 before the fixes went in.
- Known values are also recognised in **hexadecimal**, in form encoding, with lowercase percent escapes, and in base64 of the value
  plus a line ending (`echo "$KEY" | base64`).
- A broken Unicode character in one secret no longer switches off prompt scanning for all others.
- **Codex (experimental):** opaque values under names such as `access_token` in structured tool results are redacted, and so are
  secrets used as field names. Results nested too deeply to check are withheld.
- **Codex:** removing a marker in one place no longer lets a patch add one elsewhere.
- Error messages about an invalid settings file no longer quote the file, which could contain a secret.
- **Windows: `hushout exec` changed commands for Git Bash programs** (0.4.0 to 0.5.1). Git Bash, MSYS2 and Cygwin programs read their
  command line by other rules than Node quotes for, so pairs of backslashes were halved: `hushout exec -- bash -c '…'` could run an escaped
  `\$(…)` as a command, or turn `\\server` paths into `\server`. Arguments now reach them exactly as written.

### Changed
- `hushout doctor --agent codex` checks matcher, hook type, timeout and duplicates of the registered hooks, tests prompt blocking and the
  patch guard, and says so when prompt scanning is off.
- Scanning time hardly depends on the number of known secrets any more: 2,000 values in a 4 MB output took 0.3 s instead of 3.6 s.

### Fixed
- Code references after a credential name, such as `config.db1.password` or `src/auth2/keys.ts`, are no longer taken for credentials. One
  blocked a harmless prompt. Values known from `.env` are still redacted whatever they look like.

### Codex (experimental), from a third GPT-6.3 Astra session
- Credentials in structured MCP results are also replaced where the same value is copied into text or map keys; results with too many,
  too long or too deeply nested credential values are withheld.
- `hushout redact --mcp-result` filters one MCP tool result in a server you run, before Codex receives it.
- `hushout scan --agent codex` counts known values in Codex's local records (sessions, logs, databases) without printing them.
- `hushout doctor --agent codex` rejects hooks registered as asynchronous, which can't block output.
- Tested on Windows with Codex CLI 0.178.0, owner-trusted hooks and a local mock model: see [docs/codex.md](docs/codex.md).

### Added
- `scripts/live-agents.mjs` and a CI workflow: real Claude Code and Codex on Windows, macOS and Linux against a local mock model.

## [0.5.1]: 2026-12-17

### Added
- Opaque tokens in `Authorization: Bearer …`, `x-api-key: …` and similar headers are redacted, as printed by `curl -v` or request logs.
  Before, only tokens with a known format or from `.env` were caught there.
- Quoted passwords that contain symbols, such as `"password": "…&…!"`, are redacted.
- Passwords in URLs without a user name (`redis://:…@host`), secrets in JSON inside a JSON string, and names that end in `_PAT`. Found by
  running the synthetic test cases of [secret-redaction](https://github.com/ZviBaratz/secret-redaction) against hushout.

### Fixed
- Paging cursors (`nextPageToken`, `page_token`, AWS `NextToken`) are no longer redacted as secrets. An agent could not fetch the next page
  of a list. Found while reading Gmail results with hushout on. Values known from `.env` are still redacted under any name.

### Security
Defects found by an audit with GPT-6.3 Astra (in OpenAI Codex), each reproduced separately before the fix went in. All of
them affect 0.5.0.
- **`hushout install` and `uninstall` could remove another tool's hook** when its command contained both `hushout` (for example in a
  folder name) and the word `hook`. If that hook denied commands, its protection was lost. Only hushout's own commands are replaced now.
- Secrets used as JSON property names are redacted, and text nested under an image label is checked.
- Every password in a comma-separated list of connection URLs is redacted, not only the first.
- Colour codes between a name and its value, or inside a token, no longer hide it.

## [0.5.0]: 2026-12-16

### Security
- **hushout no longer stays silent when another agent runs its Claude Code hook.** GitHub Copilot CLI runs the hooks in a project's
  `.claude/settings.json` but sends tool output in a different field, so hushout found nothing, printed nothing, and the model saw the
  secret (verified on Copilot CLI 1.0.127). The hook now answers Copilot in the format it understands, so that output is redacted. For
  payloads it doesn't recognise it warns: exit status 2 when the output contains a secret it could not redact, status 1 otherwise. A
  warning does not hide the output. hushout still supports Claude Code only; see the gaps in docs/agent-adapters.md.

- **`hushout install` on Windows now writes a hook command that Copilot CLI can start.** Copilot runs hooks through PowerShell, where the
  old command (a quoted path first) was a syntax error, so nothing was redacted there. Run `hushout install` again to update it; `doctor`
  warns about the old form. Claude Code was not affected.
- **Removed the experimental `--wrap-secret-commands` option** (0.3.0 to 0.4.1, off by default). It rewrote a command before Claude Code
  checked it, so a deny rule that named a whole compound command, such as `Bash(cat .env; exit 3)`, no longer blocked it. If you turned it
  on: 0.5.0 ignores the old setting, so output of failing commands is no longer redacted; `doctor` says so, and `hushout install` cleans
  it up. Use `hushout exec` or deny rules instead. On 0.4.1 or older, turn it off with `hushout install` without the option.

### Added
- **Experimental, not a supported integration:** an adapter layer for other agents (`hushout hook --agent <name>`) and adapters
  for OpenAI Codex, GitHub Copilot CLI and OpenCode (a plugin), with `install`, `uninstall` and `doctor --agent <name>`. Claude Code behaviour is unchanged. Limits: [docs/agent-adapters.md](docs/agent-adapters.md).

- **Experimental:** `hushout exec -- <command>` runs a command and redacts its output while it runs. It covers output that skips hooks
  or that hooks can't change: long commands in Codex, background commands in Copilot CLI, failing commands in Claude Code. Read the limits
  in [docs/agent-adapters.md](docs/agent-adapters.md) first; never approve `hushout exec` as a prefix.

### Changed
- CI runs only for pull requests into `main`, so a stack of branches no longer starts the full matrix for each layer.
- Invalid hook input now exits with status 1 instead of 0, so Claude Code shows the warning. It still never blocks a tool call.

## [0.4.1]: 2026-12-09

### Fixed
- **Commands no longer act on bad arguments.** `hushout install --help` used to install into `~/.claude/settings.json`, and
  `--settings` without a file name fell back to it. Every command now checks its options first. Unknown options, missing values
  and conflicting scopes (e.g. `--project --local`) exit with status 2 and "Nothing was changed". `--help` and `-h` print help.
- **Clones in any folder are recognised.** `doctor` and `uninstall` only recognised hushout's hooks when the command path
  contained "hushout". Hooks installed from a clone in another folder were reported as missing, left behind by `uninstall`, and made
  one doctor test fail. A hook that runs `<dir>/dist/src/cli.js` of a package named `hushout` now counts too. Reported in #22.

## [0.4.0]: 2026-12-08

### Security
- **`@`-attached secret files were not protected.** Claude Code adds a file mentioned with `@` (e.g. `@.env`) without any tool call,
  so no tool hook sees it. Verified on 2.1.339: the value reached the reply and the transcript. A new `UserPromptSubmit` hook now
  blocks prompts that attach secret files or contain a recognised secret value. The prompt is never sent to the model, and its text is
  kept out of Claude Code's block message. Claude Code may still keep a copy in local files. `HUSHOUT_PROMPT_SCAN=warn|off` changes
  this behaviour.

### Added
- `hushout doctor` prints the effective settings (prompt scanning, failed-command wrapping, fail-open) for the current directory.
- README "Configuration" section.

### Changed
- `hushout install` registers a fourth hook (`UserPromptSubmit`). Existing npm installs: run `hushout install` again; `doctor` flags it.

## [0.3.0]: 2026-12-07

### Added
- **Experimental:** `hushout install --wrap-secret-commands` redacts the output of *failing* Bash commands that read `.env` files or
  other secret sources. It runs them in a subshell that always succeeds and prints the real exit status, so the output reaches
  redaction. Off by default: Claude Code re-checks permissions on the rewritten command, so expect approval prompts for those commands.
  `hushout doctor` reports whether it is on. Verified live on Claude Code 2.1.339 (Windows).
- `docs/roadmap.md` (public v1.0 criteria), an "Other coding agents" status table, and a test-report issue template.

### Fixed
- `hushout doctor` reported "plugin enabled" when the plugin was enabled for your user but disabled in the current project, where
  its hooks don't run. It now applies the same precedence as Claude Code (local over project over user) and says "installed but
  disabled" instead of "not installed" when the plugin is turned off.

## [0.2.1]: 2026-12-07

### Added
- `stable` plugin channel: `claude plugin marketplace add Nivethan1/hushout#stable` installs only released versions. The publish
  workflow fast-forwards `stable` after a release passes CI, the security scans and npm publishing.

### Fixed
- `hushout doctor` now also self-tests the plugin's own installed copy, started with `node` from PATH as Claude Code does, so a broken
  plugin install or a missing `node` is reported instead of passing.
- `hushout uninstall` no longer leaves a `.hushout-backup` containing hushout's own hooks. Only the first install backs up, and only
  your original settings.

### Changed
- Releases are published to npm by GitHub Actions with trusted publishing and signed provenance, only after all CI and security checks
  pass on the tagged commit (see SECURITY.md, "Verifying a release").

## [0.2.0]: 2026-12-07

### Security
- **Fixed: crafted tool output could make redaction slow enough to time out the hook**, which lets the original output through.
  Three rules (`jwt`, `url-password`, `secret-assignment`) and the `private-key` rule took quadratic time on inputs such as
  `eyJ-eyJ-…` (~7 s for 100 KB; minutes for 1 MB). All rules are now linear-time (≤ ~0.7 s per MB for the slowest known input), and
  `test/adversarial.test.ts` checks seven worst-case inputs at 512 KB each. Upgrade recommended.

### Added
- **Write-back guard:** a `PreToolUse` hook on Write, Edit, MultiEdit and NotebookEdit asks for approval when a change would *add*
  `[REDACTED:…]` markers to a file, so the real secrets in that file aren't overwritten by marker text. Live-tested in Claude Code
  2.1.337. Plugin users get it automatically; npm users run `hushout install` again to add it.
- **`hushout doctor`:** checks the installation (settings hooks or the enabled plugin, stale paths, `disableAllHooks`), runs the real
  hook on a fake token, and lists the names (never values) of known secrets (#13).
- **More formats:** PGP private key blocks, private keys cut off before their END line (`head -5 id_rsa`), and JSON-escaped forms of
  known values (quotes, backslashes and newlines as they appear inside JSON).
- Property tests (random mixed output: planted secrets removed, redaction idempotent, shape preserved), `scripts/bench.mjs` (#16), and
  docs: [threat model](docs/threat-model.md), [architecture](docs/architecture.md), [benchmarks](docs/benchmarks.md).

### Changed
- The note to the model now also says never to write the markers back into a file.

## [0.1.3]: 2026-12-07

### Added
- Known secrets are also redacted in their URL-encoded and base64/base64url forms (#11).
- `basic-auth` rule: HTTP Basic credentials (`curl -v`, logs) and Docker `config.json` `auth` values, only when they decode to
  `user:password`. No matches across 5,097 dependency and source files.

## [0.1.2]: 2026-12-07

### Fixed
- `.env` values in quotes that span several lines (e.g. PEM private keys) were read as just their first line, with the opening
  quote, so the exact-value match missed them. Each long line of such a value is now also matched on its own.

### Added
- GitLab personal access tokens (`glpat-`).
- Live canary scenarios for MCP tool output and WebFetch (both redacted; see the WebFetch note in the README).
- Contributor docs: expanded CONTRIBUTING, `docs/adding-a-rule.md`, issue and PR templates, Code of Conduct.
- CI: CodeQL, dependency review on pull requests, a gitleaks history scan, and Dependabot for Actions and npm.

## [0.1.1]: 2026-12-07

### Added
- Claude Code plugin packaging: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`. Install with
  `claude plugin install hushout --marketplace Nivethan1/hushout`. The plugin declares no network hosts.
- Compiled `dist/src` is committed for the plugin; CI fails if it drifts from `src/`.

### Changed
- Requires Node.js 22+ (Node 20 is end-of-life). CI covers Node 22, 24 and 26 on Linux, Windows and macOS.
- README lists Prismor under related projects.

## [0.1.0]: 2026-12-07

### Added
- `hushout hook`: Claude Code PostToolUse hook that redacts secrets in tool output via `updatedToolOutput`, preserving the output shape.
- Exact-value matching from `.env*` files (cwd and parents), `~/.npmrc`, `~/.pypirc` and secret-named environment variables.
- 15 credential-format rules, with a placeholder filter and a false-positive test suite.
- `hushout install` / `uninstall`: idempotent settings.json management with backup.
- `hushout scan`: read-only transcript audit (counts only).
- `hushout redact`: stdin filter.
- `PostToolUseFailure` hook: warns the model (and asks it to tell the user to rotate) when a failed tool call exposed a secret. Claude Code
  does not allow replacing failed-call output.
- `scripts/live-canary.mjs`: live end-to-end verification against headless Claude Code (dev only, not published).

### Security
- Fails closed on internal errors. ReDoS-resistance tests (adversarial inputs up to 1 MB). Install refuses shell metacharacters in paths.
