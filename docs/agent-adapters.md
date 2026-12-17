# Agent adapters: design notes

hushout supports **Claude Code**. Adapters for other agents are **experimental**; this page records how they work and
what has been observed, not what is promised.

## Shape

```
agent ──payload──▶ identify.ts ──▶ adapter.parse ──▶ run.ts (shared engine) ──▶ adapter.replaceOutput / blockPrompt / … ──▶ agent
```

- `src/agents/identify.ts`: which agent sent this payload. Anything that could be Claude Code stays Claude Code.
- `src/agents/adapter.ts`: the interface. An adapter translates payloads and answers, and lists its capabilities.
- `src/agents/run.ts`: one flow for all adapters: redaction, prompt scanning, write-back guard, fail-closed handling.
- `src/agents/registry.ts`: the adapters `--agent` accepts.

## Decisions

1. **Claude Code keeps its own path** (`src/hook.ts`). Moving it behind the interface would risk the supported integration for no user
   benefit. Only prompt scanning and marker counting are shared.
2. **One answer per agent, never a combined one.** Codex ignores a valid `decision: block` when `updatedToolOutput` is also present,
   so an answer that tries to please every agent would leak.
3. **The payload decides the adapter; `--agent` states what to expect** (`--agent claude` skips the guessing)**.** Known payloads are handled without the option. With it, a
   changed payload format produces a warning (and on Codex, withheld output) instead of an answer the agent ignores.
4. **Unrecognised tool output is never silent.** Status 2 if it contains a known secret, otherwise 1. See `runForeignPayload`.
5. **Capabilities are data**, so `doctor` and the docs can state the gaps. `yes` means observed in a live run.
6. **No new dependencies.**

## How behaviour is checked

Each agent runs against a local mock model that scripts one tool call and records every request. That shows exactly what would reach
the model, without trusting a model's own description. Only fake secrets are used, in separate config directories.

## Setup commands

`hushout install --agent <name>`, `uninstall --agent <name>` and `doctor --agent <name>` (`src/agents/setup.ts`). They only touch the
agent's own hooks file, never Claude Code's settings, and keep hooks the user added. The registered command uses absolute paths to Node
and hushout, so neither PATH nor a file in a repository can replace them; reinstall after moving or upgrading Node. `doctor` runs the same
command through the same kind of shell, compares the registered command with the expected one (it never runs a command it finds in a
file), and prints the known gaps.
A hook installed this way, and trusted by a person in `/hooks`, was verified inside Codex on Windows on 2026-12-17.

## `hushout exec`: redacting at the source

`hushout exec -- <command>` (`src/exec.ts`, `src/stream.ts`, experimental) runs a command and redacts stdout and stderr while it prints.
What leaves the command is already redacted, so it doesn't matter which path the agent uses. Raw fake secrets in the recorded model
requests, same command with and without it:

| Situation | Plain, with hushout's hook | With `hushout exec` |
|---|---|---|
| Codex: command that runs for 18 s | 18 raw values | 0; exit status kept |
| Copilot CLI: background command that finishes after the turn | 18 raw values | 0; exit status kept |
| Claude Code: failing command | raw values (documented limitation) | 0; exit status kept |

Complete lines are passed on at once and finished words after a one-second pause, so progress stays visible. Limits:

- **It only protects commands that are started with it.** Nothing starts it automatically (next section).
- **Never approve `hushout exec` as a prefix** ("don't ask again for commands that start with…"): like `npx` or `sudo`, it runs whatever
  follows. Approve the full command. Rules that forbid a command by its first words don't see it behind `hushout exec` either.
- The command doesn't get a terminal: programs may drop colours, buffer their output or refuse to ask questions.
- It treats output as UTF-8 text; other encodings and binary output are damaged. A secret printed in UTF-16 is not recognised.
- stdout and stderr are separate streams, so lines from the two can change places.
- `.env` is read when the command starts. Values added later are only caught if their format is known.
- It waits until everything the command started has closed its output.
- After the BEGIN line of a private key, output is held back until its END line, or until eight lines in a row don't look like part of a
  key. A key with more ordinary lines than that inside it is not recognised, nor is one that is both wrapped at under 16
  characters and printed with something before each line. Over 256 KB of key, the rest is dropped.
- A single secret without white space that is longer than 256 KB is replaced by `[REDACTED:split-output]`, and so is other text of that
  length that starts like a token. Around such a token a secret attached to it without a space, or the rest of a URL password that
  contains brackets, commas or semicolons, may not be recognised.
- On Windows, stopping hushout itself can leave a program started through a `.cmd` file running.
- On Windows, arguments for `.cmd` tools may not contain `" % ! ^ & | < >`; hushout refuses to run them.
- On Windows, Git Bash, MSYS2 and Cygwin programs (recognised by the runtime they load, and Git's `bin\bash.exe` and `bin\sh.exe`) get
  their arguments exactly as written. hushout refuses to run them with an argument over 8,000 characters, which Git Bash would cut short,
  or while `MSYS` or `CYGWIN` contains `noglob`. Shims that only pass their arguments on to such a program (Scoop, Chocolatey, `.cmd`
  wrappers) are not recognised; start the real program instead. Started from Git Bash, path-like arguments such as `/usr/bin` are
  converted by Git Bash before hushout sees them, as for any Windows program; `MSYS_NO_PATHCONV=1` turns that off.

### Why hushout doesn't wrap commands by itself

Codex lets a `PreToolUse` hook rewrite a command, which could add the wrapper automatically. We tested that and decided against it,
because Codex checks the **rewritten** command only (0.177.4, Windows):

| Command | As typed | Rewritten by a hook |
|---|---|---|
| `git status`, forbidden by the user's rules | rejected | **ran** when wrapped in another program, or piped with `2>&1` or a quoted path |
| `Remove-Item -Recurse -Force …` | needed approval | **ran without approval** |

Only a plain pipe without redirection kept the rules working, and that loses the exit status and stderr. Rewriting would therefore trade a
leak for a hole in the user's own safety rules.

## OpenCode (2.5.1, Windows, 2026-12-15)

OpenCode loads hushout as a plugin inside its own process (`src/agents/opencode.ts`), so it isn't a hook adapter and `hushout hook`
doesn't accept it. The installed file only loads hushout from where it is installed. If that fails, it withholds output and prompts.

| Plugin action | Effect |
|---|---|
| replace `result` or `error` in `execute.after` | the model sees the replacement; the exit code line is kept |
| change `messages` in `context` | the model request is sent with the change |
| change `system` in `context` | same; this is where `AGENTS.md` text is sent |
| replace `request` in `http.request` | the provider receives the replacement |
| throw in `execute.after` | the output is withheld |
| throw in `prompt` | the prompt is not sent; the user only sees a generic error |
| throw in `setup`, a syntax error, or no plugin exported | **OpenCode runs without the plugin, with no message** |
| register an unknown tool hook | throws in `setup` |
| register an unknown session hook | accepted, never called |

Because of the last rows, the installed file and `setup` never throw: if hushout can't be loaded or a hook is refused, they stop
prompts and model requests instead (as long as OpenCode accepts at least one of those hooks). `http.request` redacts the final request once more, so a missed or renamed hook elsewhere is
still caught; with only that hook active, no secret reached the mock model in the tested cases. It only
changes conversation text, never the model name, options or provider credentials. It skips text written by the model (tool-call
arguments, reasoning) and inline base64 files, isn't used by providers connected over WebSockets, and is off when
`HUSHOUT_PROMPT_SCAN` is `warn` or `off`. Untested: providers that sign the request body (Amazon Bedrock); if the signature is made
first, a request that had to be changed is rejected by the provider, not leaked.

Verified with hushout installed in an isolated configuration: shell output, stderr, failed commands, background commands and commands
that outlive their timeout, file reads, failed reads, search, web fetches, MCP tools (success and error), subagents, instruction files, compaction,
typed secrets, files attached with `--file`, encoded, split, Unicode and 2 MB output, four sessions at once, and refusing to write markers.
Known gaps:

- OpenCode keeps raw command output in its local data folder.
- Written for OpenCode 2.x. OpenCode 1.x has a different plugin interface and is not supported; the file would not protect anything there.
- If OpenCode doesn't load the plugin file at all (moved folder, plugins turned off), nothing is protected and nothing says so.
- The plugin API is new and changing. If OpenCode renamed both `context` and `http.request`, protection would be reduced without an error.
- Attachments added in the interactive interface are untested. hushout refuses prompts that attach a file with a secret-file name.
- Tool-call arguments and reasoning are not redacted. They come from the model, which should only have seen markers.

## Copilot CLI (1.0.127, Windows, 2026-12-15)

| Hook answer | Own hook files | Via `.claude/settings.json` |
|---|---|---|
| `modifiedResult` (tool output) | replaces it | replaces it |
| `hookSpecificOutput.updatedToolOutput` | not tested | ignored, **the original output is sent** |
| `decision: block` (prompt) | blocks | blocks |
| exit status 2 with stderr | not tested | shown to the user, **the original output is sent** |
| exit status 1 | **the original output is sent**, no message | same |
| timeout | **the original output is sent**, no message | not tested |

On Windows Copilot starts hooks through PowerShell. A command that begins with a quoted path is a syntax error there, so the hook never
runs and **the original output is sent**. `hushout install` therefore writes the path to Node without quotes, in its short form (`C:/PROGRA~1/…`) if it contains a space, and `doctor` warns about hooks
written before that.

Verified with hushout installed in an isolated Copilot home: shell output, failed shell commands, the file-view tool, prompts, and
refusing to write markers. Known gaps:

- **Commands that finish after the model ended its turn.** Copilot then adds the full output to the conversation by itself, without
  running a hook. Secrets in it are **not** redacted, unless the command was started with `hushout exec`.
- **Errors of failed tools other than shell commands** can't be replaced, and the hook may get a shorter text than the model.
- Prompt blocking works but GitHub's documentation doesn't promise it, so it may change.
- Copilot keeps the original prompt text in its local session files.
- `@file` mentions were not attached in non-interactive runs. Interactive runs are untested, so hushout blocks `@secret-file` prompts.

## Codex (0.177.4, Windows, 2026-12-15)

| Hook answer to PostToolUse | What reached the model |
|---|---|
| `decision: block` + `reason` | `reason` replaces the output; `additionalContext` arrives as a separate developer message |
| `updatedToolOutput`, alone or together with `block` | **the original output** |
| exit status 2 with stderr | stderr replaces the output |
| exit status 1, or a timeout | **the original output** |

Verified on 2026-12-17 with hushout's hooks trusted in an isolated Codex home and a local mock model: successful and failed commands, a known
value printed as hex, a token typed into a prompt, and a patch that would add a marker.

Known gaps:

- **Commands that run longer than about 10 seconds.** Codex returns what they printed so far to the model without running any hook;
  PostToolUse only fires for the last part. Secrets in the earlier part are **not** redacted, unless the command was started with
  `hushout exec`.
- **A replacement counts as a failed tool call.** The exit status is lost. In code mode the call throws, so later commands in the same
  script don't run. The replacement text says the command did run, so that the model doesn't repeat it.
- Codex keeps raw command output in its local session files.
- Hooks must be trusted by the user in Codex (`/hooks`) before they run.
