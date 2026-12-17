# Compatibility

hushout protects credentials in AI coding agents in general. It must not depend on one AI provider: detection and redaction live in one
shared engine, and each agent gets an adapter that only translates. Claude Code and OpenAI Codex have equal priority in development,
testing and maintenance, and so do Windows, macOS and Linux.

## What the words mean

| Evidence | Meaning |
|---|---|
| **Live** | The real agent ran with a real model |
| **Mock** | The real agent ran against a local mock model that records every request. It shows exactly what the model would have received |
| **Simulated** | Only hook payloads were tested, without the agent |
| **None** | Not tested |

An agent is called **Supported** when successful tool calls, failed tool calls and prompts are each covered or documented as a gap, with
mock or live evidence on Windows, macOS and Linux, and at least one live session. File writes, install and uninstall need at least
simulated evidence on all three. Until then it is **Experimental**.

## Matrix (2026-12-17)

| Agent | Status | Windows | macOS | Linux |
|---|---|---|---|---|
| Claude Code 2.1.351 | **Supported** | Mock, Live (2.1.348) | Mock | Mock |
| [OpenAI Codex 0.178.0](codex.md), trusted hooks and explicit filtering | Experimental | Mock | None | None |
| OpenAI Codex 0.177.4, automatic hooks | Experimental | Mock | Simulated | Simulated |
| OpenAI Codex 0.177.4, `hushout redact` before a prompt | Experimental | Mock | Mock | Mock |
| OpenAI Codex 0.177.4, `hushout exec` around a command | Experimental | Mock (by hand) | Mock | Mock |
| GitHub Copilot CLI 1.0.127 | Experimental | Mock | Simulated | Simulated |
| OpenCode 2.5.1 | Experimental | Mock | Simulated | Simulated |
| Gemini CLI, Antigravity CLI | Researching | None | None | None |
| Cursor, Devin (formerly Windsurf), Kiro | Waiting for a way to replace tool output | None | None | None |

The published 0.5.2 package was checked the same way on Windows, from npm in a clean folder: Claude Code 2.1.351 cases as in the CI
run, Codex with `hushout redact` before the prompt, and `hushout doctor --agent codex` on newly installed hooks.

The unit tests run on all three systems with Node 22, 24 and 26. The mock runs of Claude Code and Codex are automated: `scripts/live-agents.mjs`,
[run by CI](https://github.com/Nivethan1/hushout/actions/workflows/live-agents.yml) with Node 24.

## What was observed

| Situation | Claude Code | Codex with trusted hooks (Windows) |
|---|---|---|
| Successful command | Redacted | Redacted |
| Failed command | **Not redacted**, hushout warns | Redacted |
| Known value printed as hex (since 0.5.2) | Redacted | Redacted |
| Command still running after about 10 s | Not tested here | **Not redacted** |
| The same commands through `hushout exec` | Redacted | Redacted |
| Secret typed into a prompt | Blocked | Blocked |
| Write that adds a `[REDACTED:…]` marker | Asks first | Denied |
| Local session files | Redacted output; a blocked prompt may remain | **May keep the original output** |

Codex runs hooks only after you trust them in `/hooks`. CI can't do that, and hushout doesn't work around it, so automatic Codex hooks on
macOS and Linux need a person: [try it](try-other-agents.md). Per-agent details: [agent-adapters.md](agent-adapters.md).

The [Codex 0.178.0 verification guide](codex.md) separates requests, local records and approval behaviour.
On Windows, trusted hooks missed partial output and MCP errors. For jobs that can yield, use an explicitly
reviewed wrapper from the start. Filter MCP results inside the server if you control it.

## Testing requirements

Every change to the engine is checked against all adapters. Besides leaks, the tests must cover harmless text, because a false positive can
stop a prompt or a result:

- Code references after a credential name, such as a configuration path or a source file. One blocked a real message on 2026-12-17: it
  came from a subagent, and Claude Code passes those through the prompt hook too. Fixed, with regression tests for Claude Code's and
  Codex's paths.
- Values that only resemble code references, and values known from `.env`, must still be redacted.
- Paging cursors, placeholders, and field names that equal a weak known value.
- A live check counts as protected only with proof that the agent did its work, not just because no secret was sent.

Test data is always synthetic.

## Where this is going

1. Codex: trusted hooks on macOS and Linux, MCP tools and interactive sessions, then a decision on **Supported**.
2. Copilot CLI and OpenCode: the same mock runs on macOS and Linux.
3. Gemini CLI: an adapter, as its `AfterTool` hook can replace a result.
4. Cursor, Devin and others: an adapter as soon as an official interface can replace what the model sees. Until then, `hushout redact` and
   `hushout exec` work in any terminal.

hushout uses documented interfaces only and never works around an agent's own permissions.
