# Agent adapters: design notes

hushout supports **Claude Code**. Adapters for other agents are **experimental and unreleased**; this page records how they work and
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
3. **The payload decides the adapter; `--agent` states what to expect.** Known payloads are handled without the option. With it, a
   changed payload format produces a warning (and on Codex, withheld output) instead of an answer the agent ignores.
4. **Unrecognised tool output is never silent.** Status 2 if it contains a known secret, otherwise 1. See `runForeignPayload`.
5. **Capabilities are data**, so `doctor` and the docs can state the gaps. `yes` means observed in a live run.
6. **No new dependencies.**

## How behaviour is checked

Each agent runs against a local mock model that scripts one tool call and records every request. That shows exactly what would reach
the model, without trusting a model's own description. Only fake secrets are used, in separate config directories.

## Setup commands

`hushout install --agent <name>`, `uninstall --agent <name>` and `doctor --agent <name>` (`src/agents/setup.ts`). They only touch the
agent's own hooks file, never Claude Code's settings. `doctor` runs a self-test in the agent's format and prints the known gaps.
Not yet verified live: a hook installed this way running inside Codex, because the user has to trust it first.

## Codex (0.177.4, Windows, 2026-12-15)

| Hook answer to PostToolUse | What reached the model |
|---|---|
| `decision: block` + `reason` | `reason` replaces the output; `additionalContext` arrives as a separate developer message |
| `updatedToolOutput`, alone or together with `block` | **the original output** |
| exit status 2 with stderr | stderr replaces the output |
| exit status 1, or a timeout | **the original output** |

Known gaps:

- **Commands that run longer than about 10 seconds.** Codex returns what they printed so far to the model without running any hook;
  PostToolUse only fires for the last part. Secrets in the earlier part are **not** redacted.
- **A replacement counts as a failed tool call.** The exit status is lost. In code mode the call throws, so later commands in the same
  script don't run. The replacement text says the command did run, so that the model doesn't repeat it.
- Codex keeps raw command output in its local session files.
- Hooks must be trusted by the user in Codex (`/hooks`) before they run.
