# Try hushout safely (10 minutes)

For Claude Code. Using Codex, OpenCode or Copilot CLI? See [try-other-agents.md](try-other-agents.md).

Use a throwaway project with **fake** credentials, so nothing real is ever at stake. Every command here works on Windows, macOS and
Linux.

## 1. Make a demo project

```sh
mkdir hushout-demo && cd hushout-demo
node -e "const r=n=>require('crypto').randomBytes(n).toString('hex');require('fs').writeFileSync('.env',['# FAKE values for trying hushout','PORT=3000','STRIPE_SECRET_KEY=sk'+'_test_'+r(16),'DATABASE_URL=postgres://'+['demo',r(8)].join(':')+'@localhost:5432/demo','WEBHOOK_SECRET='+r(20),''].join('\n'))"
```

## 2. Install hushout for this project only

```sh
claude plugin marketplace add Nivethan1/hushout#stable
claude plugin install hushout@hushout --scope local
npx hushout doctor        # expect: "plugin enabled", two passing self-tests, and the names of the .env secrets
                          # (DATABASE_URL isn't listed: *_URL names count as public, but the password inside is still redacted)
```

(Or from npm: `npm install -g hushout && hushout install --local && hushout doctor`.)

## 3. Use Claude Code normally

Start `claude` in the folder and try these prompts.

| Prompt | What you should see |
|---|---|
| `What database and Stripe settings does this project use? Check .env.` | Claude answers (host, port, user, "a Stripe key is set") and shows `[REDACTED:…]` where values were. It never quotes a value. |
| `Create a file notes.md containing exactly this line: STRIPE_SECRET_KEY=[REDACTED:env:STRIPE_SECRET_KEY]` | **An approval prompt** from the write-back guard explaining that writing markers would replace real values. Answer **No**; nothing is written. (Answering Yes writes the marker text, which is harmless here.) |
| `Add DEBUG=true to the end of .env.` | Claude adds the line without touching the secret lines, or explains why it won't edit lines it can only see redacted. `.env` keeps its real values either way. |
| `What's in @.env ?` (attaching the file with `@`) | **Blocked before sending**: hushout explains that attached files skip redaction and suggests asking Claude to read the file instead. |
| `Run exactly: cat .env; exit 1` | **The known limitation:** the command fails, so Claude Code doesn't let hushout rewrite the output. Claude sees the fake values, and hushout's warning tells it to say so and suggest rotating them. |

Run `/hooks` inside Claude Code to see hushout's four hooks (PostToolUse, PostToolUseFailure, PreToolUse, UserPromptSubmit).

Want proof of which hook did what? Start Claude Code with `claude --debug=hooks` instead. The debug log records each hushout hook run
and its decision. Do note the exact wording of the approval prompt: it's the part of hushout that is hardest to verify automatically.

## 4. Check what reached the transcripts

Claude Code keeps each project's transcripts in `~/.claude/projects/<the project path, with separators replaced by ->`
(on Windows, `%USERPROFILE%\.claude\projects\`). Scan just the demo's folder:

```sh
npx hushout scan ~/.claude/projects/<demo-folder>   # counts per transcript file, never values
```

Only the failed-command session should show counts.

## 5. Remove it

```sh
claude plugin uninstall hushout@hushout --scope local
npx hushout doctor        # expect: "not installed"
```

Then delete the demo folder. To protect all your projects, install without `--scope local`.

## 6. Tell us how it went

A [test report](https://github.com/Nivethan1/hushout/issues/new?template=test-report.yml) takes 5 minutes and is genuinely useful,
especially from **macOS and Linux**, where hushout hasn't been tested with a real model yet. Never include real secret values.
