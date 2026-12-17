# `--protect-shell`: redact failed, background and timed-out commands

**Not released yet, experimental and off by default.** Claude Code's hooks can't change the output of a Bash command that fails, runs in the
background or times out. `hushout install --protect-shell` covers those by redacting the output before Claude Code receives it.

## How it works
It sets Claude Code's documented [`CLAUDE_CODE_SHELL_PREFIX`](https://code.claude.com/docs/en/env-vars) to a small script in `~/.claude`.
Claude Code then starts each Bash command through hushout, which runs it unchanged and redacts what it prints.

Claude Code checks permissions **before** it adds the prefix, so your deny rules see the command as Claude wrote it. The removed
`--wrap-secret-commands` option rewrote the command earlier and could defeat such rules.

## What was tested
Claude Code 2.1.350 on Windows, isolated home, fake secrets, every request to the model recorded:

| Command | Secrets that reached the model |
|---|---|
| fails (`cat .env; exit 4`), or is killed | 0; exit status kept |
| times out and moves to the background | 0 |
| leaves a program running that prints a secret later | 0 |
| denied by `Bash(cat .env; exit 3)` | not run |

**Not tested live on macOS or Linux, nor with Claude Code's sandbox.** The automated tests run on all three systems.

## Limits
- It covers Claude Code's Bash tool only. Errors of other failed tools, such as MCP tools, still can't be redacted.
- Each command takes longer: about 0.5 s on the Windows test machine, mostly starting Node.js twice.
- Programs see a pipe instead of a file as their output. Output that isn't text (UTF-8) is damaged.
- Hooks, MCP servers and the status line also start through the prefix. hushout recognises them by `AI_AGENT` and leaves their output alone.
- Claude Code accepts one prefix. If you already use one, hushout refuses to install this and changes nothing.
- If hushout is missing or can't start, commands don't run and say why. `hushout uninstall` always restores the setting.
- The limits of [`hushout exec`](agent-adapters.md#hushout-exec-redacting-at-the-source) for keys and very long lines apply too.
