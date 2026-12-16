# Contributing

Thanks for helping. Issues and pull requests are welcome, including your first one. If something here is unclear, that is a bug in
this file: please open an issue.

## Ground rules

- **Never commit a real credential**, even an expired one. Build fake values at runtime the way `test/fixtures.ts` does
  (e.g. `'gh' + 'p_' + ...`), so the repo never contains literal token strings that scanners or GitHub push protection flag.
- Every new rule needs a positive test **and** at least one false-positive test (`test/redact.test.ts`).
- Keep runtime dependencies at zero.
- Bypasses are security issues: report them privately (see [SECURITY.md](SECURITY.md)), not in a public issue.
- Be kind: [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup (about two minutes)

Requires Node.js 22+. No Claude Code account is needed to develop or test.

```sh
git clone https://github.com/<you>/hushout && cd hushout   # fork on GitHub first
npm install          # dev dependencies only (TypeScript, @types/node)
npm test             # builds, then runs node:test (a few seconds)
npm run typecheck
```

Try the hook by hand without Claude Code:

```sh
node -e "console.log(JSON.stringify({hook_event_name:'PostToolUse',tool_name:'Bash',tool_response:{stdout:'GITHUB_TOKEN=gh'+'p_'+'a1B2'.repeat(9),stderr:''}}))" \
  | node dist/src/cli.js hook        # prints JSON with [REDACTED:github-token]
```

## Where things live

| Path | What it does |
|---|---|
| `src/rules.ts` | Regexes for known credential formats |
| `src/secrets.ts` | Finds the *exact* secret values on this machine (`.env*`, `~/.npmrc`, env vars) |
| `src/redact.ts` | Replaces secrets in any JSON shape, keeping the shape intact |
| `src/hook.ts` | The Claude Code hooks: `PostToolUse` (redact), `PostToolUseFailure` (warn), `PreToolUse` (write-back guard), `UserPromptSubmit` (calls `src/prompt.ts`) |
| `src/prompt.ts` | Prompt check: secret files attached with `@`, and the `HUSHOUT_PROMPT_SCAN` mode |
| `src/wrap.ts` | Experimental, opt-in: wrap failing Bash commands that read secret sources so their output can be redacted |
| `src/scan.ts` | `hushout scan`: counts secrets already stored in transcripts (names and counts only) |
| `src/doctor.ts` | `hushout doctor`: installation checks and self-test |
| `src/install.ts`, `src/cli.ts` | `hushout install` / `uninstall` / `redact` / `scan` / `doctor` |
| `dist/src/` | Compiled output, **committed** because the Claude Code plugin runs it. Run `npm run build` and commit it with your change; CI fails if it is stale |
| `.claude-plugin/`, `hooks/hooks.json` | Plugin and marketplace manifests |
| `scripts/live-canary.mjs` | Optional live test in real Claude Code sessions (uses your own Claude usage) |
| `scripts/bench.mjs` | Benchmarks (`npm run build && node scripts/bench.mjs`). Run it before and after any change to rules or redaction, and put both tables in the PR |
| `docs/architecture.md` | How the pieces fit, and the rules every change must follow (e.g. linear-time regexes) |

## Your first contribution

Look for issues labelled [`good first issue`](https://github.com/Nivethan1/hushout/labels/good%20first%20issue). Each one says which
files to touch and what "done" means. Comment on the issue first so two people don't do the same work; if you go quiet for two weeks
it may be offered to someone else.

Adding a credential format is the most common first PR: see [docs/adding-a-rule.md](docs/adding-a-rule.md).

**No code needed:** follow [docs/try-it.md](docs/try-it.md) (about 10 minutes, fake credentials only) and file a
[test report](https://github.com/Nivethan1/hushout/issues/new?template=test-report.yml). Reports from macOS and Linux are the
most needed: hushout has only been tested live on Windows so far. Anything confusing you hit is a good first issue for the next person.

## Pull requests

- Keep them focused. Describe the problem first, then the change, and note anything you couldn't test.
- `npm test` and `npm run typecheck` must pass, and `dist/src` must be rebuilt.
- Put fake credentials in tests together at run time (see `test/fixtures.ts`). The secret scan reads every commit, so a literal that
  looks like a token fails it even if a later commit removes it.
- CI runs on Linux, Windows and macOS with Node 22, 24 and 26, plus CodeQL, a dependency review and a secret scan. It runs for pull
  requests into `main`; run `npm test` locally and push once when ready, rather than after every commit. If you
  change a pull request's base branch to `main`, push again to start the checks.
- A cancelled job with "The job was not acquired by Runner" means GitHub had no free machine (usually macOS), not that your change
  is broken. A maintainer will re-run it; every check still has to pass before merging.
- `main` only changes through pull requests, and every check above must pass first, for the maintainer too. Your branch must be up to date with `main` and review conversations resolved before it is merged.

## AI-assisted contributions

Fine, with two conditions: you have read and understood every line you submit (you should be able to answer review questions
without the tool), and you say in the PR that you used one. Please don't open PRs that were generated without you checking them.
