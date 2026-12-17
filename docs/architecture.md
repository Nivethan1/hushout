# Architecture

hushout is a small TypeScript program with no runtime dependencies. Each file has one job:

| File | Responsibility |
|---|---|
| `src/secrets.ts` | **Collect** exact secret values: `.env*` files (cwd and up to 6 parents, templates skipped), `~/.npmrc`, `~/.pypirc`, secret-named environment variables. Decides what "looks secret" (`looksSecret`). |
| `src/rules.ts` | **Pattern rules** for known credential formats. Each rule is a regex with the `d` flag and a named group `s` (the part replaced), plus an optional `accept` check. Every regex must stay linear-time (see below). |
| `src/redact.ts` | **Redaction engine.** `createRedactor` replaces known values (and their encoded forms), longest first, then applies the rules. `redactDeep` walks any JSON value and keeps its shape, which Claude Code requires for `updatedToolOutput`. |
| `src/hook.ts` | **Claude Code protocol.** `runHook` handles `PostToolUse` (redact), `PostToolUseFailure` (warn) and `PreToolUse` (write-back guard). Fails closed if redaction throws. |
| `src/exec.ts`, `src/stream.ts` | **`hushout exec`** (experimental): runs a command and redacts its output as it streams. |
| `src/shell.ts`, `src/shell-front.ts` | **`install --protect-shell`** (experimental): runs Claude Code's Bash commands and redacts their output. |
| `src/agents/identify.ts` | **Which agent sent this?** Recognises Copilot and Codex payloads so they are answered in their own format, and warns about payloads it doesn't know instead of silently doing nothing. Anything that could be Claude Code stays Claude Code. |
| `src/agents/` (rest) | **Other agents** (experimental): hook adapters for Codex and Copilot CLI, a plugin for OpenCode. See [agent-adapters.md](agent-adapters.md). |
| `src/prompt.ts` | **UserPromptSubmit.** Finds secret files attached with `@` and reads `HUSHOUT_PROMPT_SCAN`. The hook blocks (or warns about) prompts with secret values or such files. |
| `src/install.ts` | Adds and removes hushout's hooks in a `settings.json`, idempotently, keeping everything else. |
| `src/doctor.ts` | `hushout doctor`: installation checks and an end-to-end self-test. |
| `src/scan.ts` | Read-only transcript audit (counts only). |
| `src/cli.ts` | Command-line entry point; argument parsing only. |
| `hooks/hooks.json`, `.claude-plugin/` | Plugin packaging. The plugin runs the committed `dist/src` build; CI fails if it differs from the source. |

## Flow of one tool call

1. Claude Code runs a tool and pipes the event JSON to `hushout hook` (a fresh Node process, ~80 ms).
2. `collectKnownSecrets` reads the local secret sources.
3. `redactDeep` redacts every string in `tool_response`, skipping image data.
4. Nothing matched: print nothing, so Claude Code keeps the original output. Something matched: print `updatedToolOutput` with the same
   shape, plus an `additionalContext` note for the model. Values never appear in either.

## Rules of the road for changes

- **No dependence on one AI provider.** Detection, redaction and failure handling belong in the shared engine. Anything specific to an agent
  goes into its adapter, and a fix for one agent is checked against the others. Support levels and evidence: [compatibility.md](compatibility.md).
- **Never print, log or store a secret value**, in output, errors or tests. Tests build fake tokens at runtime (`test/fixtures.ts`) so no
  token-shaped literal is committed.
- **Keep regexes linear-time.** A hook that times out lets the original output through, so slow redaction is a security bug. Avoid `\b`
  before a token whose character class contains `-` (use a lookbehind), avoid nested or adjacent unbounded quantifiers over the same
  characters, and add your worst case to `test/adversarial.test.ts`.
- **Every new rule needs false-positive tests** as well as positive ones: hiding ordinary output makes the agent less useful.
- **No runtime dependencies** without an issue discussing why.
- Rebuild before committing (`npm test` does), because the plugin runs `dist/src`.
