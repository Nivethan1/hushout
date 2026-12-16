# hushout threat model

hushout is a defence-in-depth layer that reduces **accidental** exposure of secrets to an AI coding agent's model. This page says what
it protects, what it doesn't, and why. It was written by the maintainer and has not been reviewed by an independent security auditor.

## What it protects

| Asset | Protection |
|---|---|
| Secret values on the developer's machine (`.env*` files, secret-named environment variables, `~/.npmrc`, `~/.pypirc`) | Replaced in the output of **successful** tool calls before the model sees it, including their JSON-escaped, URL-encoded and base64 forms |
| Credentials with a recognisable format (keys, tokens, private keys, passwords in URLs, Basic auth) | Replaced by pattern rules, whether or not they are stored locally |
| Real secrets inside files the agent edits | The write-back guard asks the user before a write that would replace them with `[REDACTED:…]` markers |
| Secrets already in old transcripts | `hushout scan` reports them (counts only) so they can be rotated |

## Trust boundaries

```
 tool (Bash, Read, MCP server, WebFetch…) ──output──▶ Claude Code ──PostToolUse JSON──▶ hushout ──redacted output──▶ Claude Code ──▶ model
                                                       ▲                                   │
                                                       └── transcript, telemetry ──────────┘ (see "not protected")
```

- **Trusted:** the hook process, Node.js, the files hushout reads to learn secret values, and Claude Code itself.
- **Untrusted:** everything in tool output (it may come from a malicious repository, web page or MCP server).

## Not protected (by design or by Claude Code's architecture)

| Gap | Why | Mitigation |
|---|---|---|
| Output of **failed** tool calls | Claude Code lets `PostToolUseFailure` hooks add context but not replace output | hushout warns the model and asks it to tell the user to rotate; add `permissions.deny` rules for secret files. Experimental `--wrap-secret-commands` makes failing Bash commands that mention a secret source succeed (real status as text) so they're redacted; deny rules that name a whole compound command no longer match such a command |
| Output when the hook **times out or crashes before replying** | Claude Code discards a timed-out hook's output and proceeds | Linear-time redaction (worst case ~20 ms per MB); 30 s timeout; `hushout doctor` catches broken installs |
| **Telemetry** (OpenTelemetry tool content, when enabled) | Recorded from the original output | Leave `OTEL_LOG_TOOL_CONTENT` off (the default) |
| **WebFetch's internal processing** | Claude Code runs a model over a fetched page before the tool result exists | Don't fetch pages containing your secrets |
| **Prompts** you type or paste, and files attached with `@` | Not a tool call; Claude Code lets a `UserPromptSubmit` hook block or add context, not rewrite | Since 0.4.0, prompts with a recognised secret value or an `@`-attached secret file are blocked before the model sees them. Unrecognised secrets pass. A blocked prompt can remain in Claude Code's local transcript |
| **Effects of the tool itself** (a command that uploads a secret) | The hook runs after the tool | Permission rules, sandboxing |
| Secrets not stored locally and with no known format | Nothing to match | Keep secrets in `.env*` or the environment so exact matching applies |
| Transformed values (hex, split, partially printed) | Not matchable reliably without false positives | — |

## Attacks considered

| Attack | Result |
|---|---|
| **Crafted output that makes the regexes slow**, so the hook times out and the original output goes through | Fixed in 0.2.0: every rule is linear-time; 512 KB of each known worst-case input is tested in CI. Before 0.2.0, ~100 KB of `eyJ-eyJ-…` took ~7 s |
| **Prompt injection telling the model to decode or reconstruct a redacted value** | The model never receives the value, only a marker; nothing to decode. Encoded forms of known values are redacted too |
| **Malicious repository `.env` file** with common words as "secret" values, to hide text from the model | Possible: values of 8+ characters with a secret-looking name are redacted everywhere. This can hide information but cannot leak any; the repository author already controls that content |
| **Huge or special `.env` files** (FIFOs, devices) to block the hook | Only regular files are read; parent-directory search is limited to 6 levels |
| **Malicious project `.claude/settings.json`** pointing at a fake hushout | Out of scope: Claude Code's own trust prompt governs project settings. `hushout doctor` never runs commands from settings files; it only checks that paths exist |
| **Supply chain** | No runtime dependencies. Two dev dependencies (TypeScript, @types/node). The plugin's compiled `dist/src` is verified against the source in CI. npm releases are built from a tagged commit that passed CI. Repository rules require a pull request with all 12 CI and security checks passing before anything reaches `main`, block force-pushes and deletion of `main` and `stable`, and make `v*` release tags immutable |
| **hushout leaking secrets itself** | No network requests (the plugin declares no hosts); nothing written to disk except settings changes by `install`/`uninstall`; output, errors and reports contain rule and variable names, never values. Fail-closed by default: if redaction throws, the output is withheld |

## False positives and negatives

- **False negatives** are the main risk: see "Not protected". Report one privately via
  [security advisories](https://github.com/Nivethan1/hushout/security/advisories/new).
- **False positives** hide harmless text from the model (e.g. a random-looking value assigned to a `*_TOKEN` name). Public-by-name values
  (`*_PUBLISHABLE_KEY`, `*_URL`, …) and placeholders (`${VAR}`, `<token>`, `xxxx`) are excluded; the test suite includes cases found on real
  transcripts.
