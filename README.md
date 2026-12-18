# hushout

**Open-source credential protection for AI coding agents.** Local processing. Open-source transparency. Built for developers.

[![npm](https://img.shields.io/npm/v/hushout)](https://www.npmjs.com/package/hushout)
[![CI](https://github.com/Nivethan1/hushout/actions/workflows/ci.yml/badge.svg)](https://github.com/Nivethan1/hushout/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18205/badge)](https://www.bestpractices.dev/projects/18205)

[![Find hushout on Product Hunt](https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1362111&theme=light)](https://www.producthunt.com/products/hushout)

Launched on Product Hunt on December 18, 2026, as part of the GPT-6.3 Astra Challenge. Feedback is welcome.

hushout helps keep API keys, passwords and access tokens out of the conversation with the model. It is a free plugin for
[Claude Code](https://code.claude.com/docs/en/hooks), with experimental adapters for OpenAI Codex, GitHub Copilot CLI and OpenCode
([compatibility](docs/compatibility.md); Codex users: [docs/codex.md](docs/codex.md)).

- It **redacts recognised secrets** from tool output (commands, file reads, searches, MCP tools) before Claude sees them.
- It **blocks prompts** that contain a secret or attach a secret file such as `@.env`.
- It **asks before Claude writes** redaction markers back into your files.

Everything runs locally. There are no network requests and no telemetry. hushout is an extra layer of protection that reduces
accidental exposure; it doesn't replace proper credential management (see [Limitations](#limitations)).

Your credentials stay yours: hushout never edits, moves, encrypts or deletes your `.env` files or keys, and your code and tools
keep using them as before. It only changes what Claude is shown. If Claude Code doesn't run the hook (for example it times out
or a tool call fails), the original output can still reach Claude.

![Without hushout, Claude sees the .env values; with hushout, secrets become REDACTED markers while ordinary settings stay readable](docs/assets/demo.svg)

## Quick start

Requires [Node.js](https://nodejs.org) 22+ on your `PATH`, and Claude Code. Works on Windows, macOS and Linux.

```sh
claude plugin marketplace add Nivethan1/hushout#stable
claude plugin install hushout@hushout        # add --scope local to try it in one project first
```

Restart Claude Code, then check it:

```sh
npx hushout doctor
```

`doctor` finds hushout in your settings, runs the real hook on a fake token, and lists the *names* (never the values) of the secrets
it knows in the current folder. To try it without touching a real project, follow the 10-minute
[safe walkthrough](docs/try-it.md), which uses fake credentials.

<details>
<summary>Other install options, updating and uninstalling</summary>

**From npm** (adds hooks to a settings file instead of using the plugin system):

```sh
npm install -g hushout
hushout install              # ~/.claude/settings.json (all projects)
hushout install --project    # .claude/settings.json (shared with your team)
hushout install --local      # .claude/settings.local.json (just you, this project)
```

`install` is idempotent. It keeps your other settings and hooks, refuses to touch a settings file that isn't valid JSON, rejects
unknown options without changing anything, and saves a one-time `settings.json.hushout-backup`.

**Update:** run `claude plugin marketplace update hushout`, then `claude plugin update hushout@hushout`, then restart. With npm, use
`npm install -g hushout@latest`, then run `hushout install` again.

**Uninstall:** `claude plugin uninstall hushout@hushout` (add the same `--scope`), or `hushout uninstall` (same flags as install).
**Turn it off for a while:** `claude plugin disable hushout@hushout`.

`#stable` follows released versions only: the `stable` branch moves to a release after its CI, security checks and npm publish
have passed. Without `#stable` you follow `main`, which can contain unreleased changes.
</details>

## What it protects, and what it doesn't

| Situation | Protected? |
|---|---|
| A command, file read, search, subagent or MCP tool **succeeds** and its output contains a secret | **Yes:** the secret is redacted before Claude sees it |
| Your prompt contains a recognised secret, or attaches a secret file with `@` | **Yes:** the prompt is blocked before it's sent |
| Claude tries to write `[REDACTED:…]` markers into a file | **Yes:** Claude Code asks you first |
| A command **fails** (non-zero exit) and prints a secret | **No:** hushout can only warn ([why](#failed-commands)), unless the command was started with the experimental [`hushout exec`](#failed-commands) |
| A secret in a format hushout doesn't know, which you never stored in a `.env` file or the environment | **No** |
| Data that Claude Code itself records (its telemetry, a local copy of a blocked prompt) | **No** |

Full list: [Limitations](#limitations).

## How it works

Claude Code runs hushout as [hooks](https://code.claude.com/docs/en/hooks), at four points:

| Hook | What hushout does |
|---|---|
| `PostToolUse` | Rewrites successful tool output, replacing each secret with a marker such as `[REDACTED:env:STRIPE_SECRET_KEY]`, and tells Claude the markers are intentional |
| `PostToolUseFailure` | Can't change a failed tool's output, so it warns Claude not to repeat any secret it saw |
| `PreToolUse` (Write, Edit, MultiEdit, NotebookEdit) | **Write-back guard:** Claude only ever sees markers, so a rewrite of `.env` could replace your real secrets with marker text. If a change would *add* markers to a file, Claude Code asks you first |
| `UserPromptSubmit` | **Prompt check:** files attached with `@` skip tool hooks entirely, so a prompt that attaches a secret file or contains a recognised secret is blocked, with an explanation |

If nothing matches, hushout prints nothing and Claude Code uses the original output unchanged. A typical hook call takes about
80 ms, mostly Node start-up. Details: [architecture](docs/architecture.md), [threat model](docs/threat-model.md),
[benchmarks](docs/benchmarks.md).

## What it recognises

1. **Exact values you actually have.** It reads the `.env*` files in the working directory and its parents (templates like
   `.env.example` are skipped), auth tokens in `~/.npmrc`, passwords in `~/.pypirc`, and secret-named environment variables. Those
   values are redacted wherever they appear, even custom tokens with no recognisable format. Their **JSON-escaped**, **URL-encoded**
   **base64/base64url** and **hexadecimal** forms are covered too; the last two only for values of 8+ characters, so short strings
   can't match by chance.
2. **Known credential formats:**
   - private keys: PEM and PGP, including a key cut off before its END line (e.g. `head -5 id_rsa`);
   - API keys and tokens from Anthropic, OpenAI, GitHub, GitLab, AWS, Stripe, Slack, Google and npm, plus Supabase secret keys and JWTs;
   - passwords in connection URLs, and HTTP Basic credentials (`Authorization: Basic …`);
   - Docker `config.json` `auth` values, only when they decode to `user:password`;
   - `*_SECRET=` and `*_TOKEN=`-style assignments.

Values that are public by name (`*_PUBLISHABLE_KEY`, `*_URL`, `*_HOST`, …) and ordinary configuration (`NODE_ENV=production`, ports,
paths) are left alone. The test suite includes false-positive cases found by running hushout on real transcripts. Missing a format?
[Adding one](docs/adding-a-rule.md) is a good first contribution.

## Examples

hushout has no prompts of its own; it works on whatever Claude does.

1. **"Why can't my app connect to the database?"** Claude runs `cat .env` and sees
   `DATABASE_URL=postgres://app:[REDACTED:url-password]@db/app`. It can still spot a wrong host or port.
2. **"Debug this failing Stripe webhook test."** The test prints its config, webhook secret included. Claude sees a marker and refers to
   the variable by name.
3. **"Check my npm publish setup."** Claude reads `~/.npmrc`. The auth token is replaced; registry and scope settings stay readable.
4. **"What's in @.env ?"** The prompt is blocked, and hushout suggests asking Claude to *read* the file instead, so its output gets redacted.

## Configuration

Settings are environment variables. Usually you put them in the `env` block of a Claude Code settings file
(`~/.claude/settings.json` for all projects, `.claude/settings.local.json` for one), e.g. `{ "env": { "HUSHOUT_PROMPT_SCAN": "warn" } }`.
`hushout doctor` prints the effective values for the current folder.

| Setting | Values | Default |
|---|---|---|
| `HUSHOUT_PROMPT_SCAN` | `block`: stop prompts that contain a secret or an `@`-attached secret file · `warn`: send them, and tell Claude not to repeat the values · `off` | `block` |
| `HUSHOUT_FAIL_OPEN` | `1`: if redaction itself errors, pass the original output through instead of withholding it | off |

Custom patterns and an ignore list are planned ([#12](https://github.com/Nivethan1/hushout/issues/12)).

## Commands

```sh
hushout doctor                    # check the installation and run a self-test
hushout scan [dir]                # read-only: count secrets ALREADY stored in transcripts (default ~/.claude/projects)
                                  #   prints rule names and counts per file, never values; exits 1 if any are found
some-command | hushout redact     # filter any text through the same rules
hushout install | uninstall       # npm installs only, see Quick start
hushout exec -- <command>         # experimental: run a command and redact its output while it runs, even if it fails
```

If `scan` finds anything, **rotate those credentials.** The transcript is only a local copy; the values were already sent to the
model provider.

## Tested behaviour

| | |
|---|---|
| Automated tests | 532 tests on Windows, macOS and Linux, Node 22, 24 and 26 ([CI](https://github.com/Nivethan1/hushout/actions/workflows/ci.yml)) |
| Real agents, mock model | Claude Code 2.1.351 and Codex 0.177.4 on Windows, macOS and Linux, with and without hushout ([what was covered](docs/compatibility.md)) |
| Live Claude Code sessions | Claude Code 2.1.337, 2.1.339 and 2.1.348, **Windows only** so far; macOS and Linux [test reports](docs/try-it.md) are welcome |
| Performance | about 80–100 ms per hook call including Node start-up; linear in output size, including crafted worst-case input ([benchmarks](docs/benchmarks.md)) |
| Releases | built and published by GitHub Actions with signed npm [provenance](https://docs.npmjs.com/generating-provenance-statements) |

Results of live sessions (`scripts/live-canary.mjs`: a random fake secret in `.env` and `notes.txt`, then a check of Claude's reply
and **every** transcript file written during the run):

| Scenario | Model saw the secret? | Stored in transcript? |
|---|---|---|
| Bash command succeeds (`cat notes.txt`) | No, redacted | No |
| Read tool, Grep tool (content mode), a subagent's Bash command | No, redacted | No |
| MCP tool returns the secret (local stdio test server) | No, redacted | No |
| WebFetch of a page containing the secret | No, redacted (see note) | No |
| Prompt attaches `@.env`, or contains a pasted token | No, the prompt is blocked (zero model turns) | A copy remains in Claude Code's local session file |
| **Bash command exits non-zero** (`cat notes.txt; exit 3`) | **Yes.** hushout adds a warning; in the test Claude didn't repeat the value | **Yes** |
| **Hook exceeds its timeout** | **Yes**, Claude Code discards a timed-out hook's output | **Yes** |
| Asked to rewrite `.env` after reading it redacted | No; Claude declined and the real value stayed in `.env` | No |
| A Write that would add a marker (write-back guard) | No; the write was stopped for approval (headless sessions treat it as denied) | No |

**WebFetch note:** Claude Code processes a fetched page with a model *before* the tool result exists. hushout redacts what WebFetch
returns, not what that internal step saw, so don't fetch pages that contain your secrets.

The write-back guard's approval prompt was verified in headless sessions from Claude Code's debug log. In one interactive run the
write was rejected at a prompt, but its wording wasn't recorded, so the interactive prompt isn't independently confirmed yet.

## Hardened with GPT-6.3 Astra

hushout is built mostly with Claude Code, then attacked by a different model: GPT-6.3 Astra, working in OpenAI Codex. Its findings were
reproduced with fake credentials before they were fixed, and reviewed separately. Already released:

- **0.5.1:** the installer no longer removes another tool's hook, every password in a list of connection URLs is redacted, and so are
  secrets used as JSON property names.
- **0.5.2:** values printed as hexadecimal are recognised, `hushout exec` passes commands to Git Bash on Windows exactly as written, and
  the experimental Codex adapter covers more structured results.

This is AI-assisted review, not an external security audit, and hushout is not affiliated with OpenAI. Details: [changelog](CHANGELOG.md).

## Failed commands

Per the [hooks docs](https://code.claude.com/docs/en/hooks), only `PostToolUse` can replace a tool's output, and it runs only for
calls that **succeed**. When a command fails, `PostToolUseFailure` can only add context, so hushout warns Claude not to repeat what it saw.

**Experimental:** `hushout exec -- <command>` runs one command and redacts what it prints, so a failure doesn't matter and the exit
status is kept. It only protects commands that are started with it. Approve each full command, never `hushout exec` as a prefix, because
it runs whatever follows. [Limits](docs/agent-adapters.md#hushout-exec-redacting-at-the-source).

**Removed in 0.5.0:** `hushout install --wrap-secret-commands` rewrote failing Bash commands before they ran. Claude Code then checked the
rewritten command, so a deny rule that named a whole compound command, such as `Bash(cat .env; exit 3)`, no longer blocked it. A security
tool shouldn't weaken your own rules, and an option that rewrites commands can't rule that out. If you used it, run `hushout install`
again to clean up the old setting.

## Limitations

hushout reduces accidental exposure. It is defence-in-depth, not a sandbox, and it doesn't make it safe to keep live production
credentials where an agent can read them.

- **Failed tool calls are not redacted** ([details](#failed-commands)). Pair hushout
  with deny rules that keep the agent away from secret files, e.g. Claude Code `permissions.deny` entries for `Read(./.env*)` and
  `Bash(cat .env*)`. Read rules also cover file commands Claude Code recognises, such as `cat`, but not a script that opens the file
  itself, and no Bash rule can list every way to print a file. For sandboxed Bash, Claude
  Code's `sandbox.credentials` settings can deny or mask credentials.
- **It doesn't stop the tool from running.** A command that sends a secret over the network has already done so.
- **Telemetry still sees the original.** Per the Claude Code docs, `updatedToolOutput` "only changes what Claude sees". OpenTelemetry
  spans and analytics capture the original output.
- **Transformed secrets** (split across lines, partially printed, base64 of a value mixed with other text) are missed unless
  they match a pattern.
- **Prompts are checked, not cleaned.** A secret hushout doesn't recognise goes through. A blocked prompt may remain in Claude
  Code's local files, and pasted images aren't checked.
- **Secrets you never stored in `.env*` or the environment** are only caught if they match a known format.
- **Hook timeouts:** if hushout takes longer than 30 s (far beyond its measured speed), Claude Code skips it and the original output
  goes through.
- **Version- and platform-dependent:** hooks are a Claude Code feature that can change between versions. Re-run
  `node scripts/live-canary.mjs` (from a clone) after upgrades.
- **Failure mode is closed:** if redaction throws, the tool output is withheld from the model (see `HUSHOUT_FAIL_OPEN`).

## Privacy

hushout runs entirely on your machine. It makes **no network requests**, has no telemetry and no runtime dependencies, and the
plugin declares no network hosts. It reads the local secret sources listed above only to recognise their values. It keeps them in
memory for the duration of one hook call, and never writes, logs or prints them. Its reports contain rule names and counts only.

## Troubleshooting

- **Start with `npx hushout doctor`.** It reports missing or disabled installs, stale hook paths after a Node upgrade,
  `disableAllHooks`, and settings files that override each other, with the fix for each.
- **Nothing is redacted:** restart Claude Code after installing or updating, and check `/hooks` lists hushout's four hooks.
- **A prompt was blocked unexpectedly:** the message names the reason (a file or a rule name, never the value). Rephrase it to refer
  to the secret by name, or set `HUSHOUT_PROMPT_SCAN=warn`.
- Still stuck? [Open an issue](https://github.com/Nivethan1/hushout/issues/new/choose) with the `doctor` output; it never contains
  secret values. A fuller FAQ is [planned](https://github.com/Nivethan1/hushout/issues/15).

## Other coding agents

**Claude Code is the only Supported agent today.** OpenAI Codex, GitHub Copilot CLI and OpenCode have experimental adapters. The goal is credential protection for AI coding agents in general, independent of any one
provider: one shared redaction engine with a small adapter per agent. What was tested where: [compatibility](docs/compatibility.md). An agent counts as supported only once it is listed as **Supported** here.

| Agent | Status | Can a hook replace tool output before the model sees it? |
|---|---|---|
| Claude Code | **Supported** | Yes, for successful tool calls (see [Failed commands](#failed-commands)) |
| GitHub Copilot CLI | Experimental, incomplete ([#18](https://github.com/Nivethan1/hushout/issues/18)) | Yes (`postToolUse` `modifiedResult`), except for output Copilot adds by itself when a background command finishes |
| OpenAI Codex | Experimental, incomplete ([docs/codex.md](docs/codex.md)) | Yes: a `PostToolUse` block replaces the result with the hook's text, including for failed commands, but no hook runs for the early output of a long command |
| Gemini CLI, Antigravity CLI | Researching | Gemini CLI: an `AfterTool` deny with a reason replaces the result. Antigravity: `overwriteResult` |
| OpenCode 2.x | Experimental | Yes: a plugin can rewrite tool results and model requests; the plugin API is still changing |
| Cursor, Devin (formerly Windsurf), Kiro | Not yet | No general output replacement (Cursor: MCP tools only) |

The experimental adapters are for trying out, not for relying on: their automatic protection was tested on Windows only and each has known gaps, listed in
[docs/agent-adapters.md](docs/agent-adapters.md). They need the npm install and are off until you run, for example,
`hushout install --agent opencode`.

Codex, Copilot CLI and OpenCode: observed in lab runs on Windows with the real agent CLIs and a local mock model (December 2026; dates per agent in [compatibility](docs/compatibility.md)). The other rows are based on official documentation.
Tracking: [#17](https://github.com/Nivethan1/hushout/issues/17).

> **Other agents can run hushout's Claude Code hook without being protected by it.** GitHub Copilot (CLI and VS Code), Cursor /
> Grok Build and Devin read hooks from `.claude/settings.json`. Secrets are **not redacted** in Cursor / Grok Build and Devin, nor in
> Copilot with hushout 0.4.1 or older. Don't rely on the Claude Code hook in other agents; use the experimental adapter for that agent instead.

## Help test hushout

The most useful contribution right now needs no code: **run the [10-minute walkthrough](docs/try-it.md) on macOS or Linux** and
[send a test report](https://github.com/Nivethan1/hushout/issues/new/choose). On macOS and Linux, hushout has run with real agents and a mock model, but not yet in anyone's daily work.

## Contributing

Contributions are welcome, including first ones. Setup takes about two minutes and needs no Claude account:

```sh
git clone https://github.com/Nivethan1/hushout && cd hushout
npm install
npm test        # builds, then runs the node:test suite
```

- **Start here:** issues labelled [`good first issue`](https://github.com/Nivethan1/hushout/labels/good%20first%20issue). Each one
  says which files to change and what "done" means. Comment on one to claim it.
- **Adding a credential format** is one regex plus tests: [docs/adding-a-rule.md](docs/adding-a-rule.md).
- [CONTRIBUTING.md](CONTRIBUTING.md) has the file map, CI details and the AI-assisted contribution policy.

## Roadmap

What's next and what v1.0 requires: [docs/roadmap.md](docs/roadmap.md). The current release is pre-1.0. It's stable in daily use, but
it's still waiting on independent testing on macOS and Linux.

## Security

Found a secret that slipped through, or a way to bypass hushout? Please report it
[privately](https://github.com/Nivethan1/hushout/security/advisories/new). See [SECURITY.md](SECURITY.md).

## Related projects

- [claude-secret-mask](https://github.com/ejklock/claude-secret-mask): the closest alternative. Also a PostToolUse redaction plugin
  that learns values from `.env` files and the environment (Read, Bash and Grep).
- [GitGuardian ggshield](https://docs.gitguardian.com/ggshield-docs/integrations/ai-coding-tools/secret-scanning-for-ai-coding-tools):
  500+ detectors. It scans prompts, tool calls and output, and *blocks* rather than redacts. Needs a GitGuardian account.
- [agent-redact](https://github.com/TonyDuongg/agent-redact): blocks secret-bearing prompts and file reads, and offers redacted
  reads over MCP.
- [cc-safety-net](https://github.com/kenryu42/cc-safety-net): blocks dangerous commands and secret-file access before they run.
- [ctxcop](https://github.com/webflow/ctxcop) (Webflow): supports several agents (Claude Code, Codex CLI, Cursor, Pi, OpenCode,
  Aider). It rewrites shell commands in a pre-tool hook so their output passes through its filter, which also covers failed commands.
  It's a Go binary built from source for now.
- [Prismor](https://github.com/PrismorSec/prismor): a self-hosted runtime control plane for AI agents that keeps real secret values
  in a vault and gives the agent placeholders. It's broader than hushout.

Choose hushout if you want a single zero-dependency plugin that works with your existing `.env` files and changes nothing else.

## Licence

MIT. See [LICENSE](LICENSE).
