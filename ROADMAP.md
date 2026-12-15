# Roadmap

hushout stays small: one job (keep secrets out of AI agents' context), zero runtime dependencies, fails closed. Plans are tracked as
issues; anything labelled `help wanted` is open for contributions.

## Next: coverage
- More credential formats: Hugging Face (#2), DigitalOcean (#3), SendGrid (#4), Shopify (#5), Linear (#6).
- More places exact secrets live: `~/.aws/credentials` (#7), `~/.netrc` and `~/.git-credentials` (#8), `.dev.vars` and `.envrc` (#9),
  `.env` files in monorepo subdirectories (#10).
- ~~Encoded forms of known secrets: URL-encoded, Basic auth (#11)~~ done (unreleased).

## Then: control and confidence
- Project/user config for custom patterns and an ignore list (#12).
- `hushout doctor` to show what's protected without printing values (#13).
- Coverage in CI (#14), troubleshooting docs (#15), a latency benchmark (#16).

## Other coding agents
- Goal: credential protection for AI coding agents in general, not only Claude Code. Order under research: Copilot CLI, Codex,
  Gemini/Antigravity CLI, OpenCode. Nothing ships as supported until it is tested and documented.
- GitHub Copilot CLI (#18), then other agents whose hooks can replace tool output (tracking: #17). The redactor is agent-independent;
  each adapter only translates hook input and output.

## Depends on Claude Code
- Redacting output of **failed** tool calls. Claude Code currently lets hooks replace only successful output (see README,
  "Verified behaviour"). hushout warns instead; if Claude Code adds output replacement for failures, hushout will use it.

## Not planned
- A network service, telemetry, or runtime dependencies.
- Blocking commands up front (other tools do this well; see "Related projects" in the README).
