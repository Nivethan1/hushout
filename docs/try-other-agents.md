# Test hushout with Codex, OpenCode or Copilot CLI (15 minutes)

Support for these agents is **experimental**. So far it has been tested on one Windows machine only, so every report helps, above all one
that shows a leak. Use **fake credentials** and a throwaway folder. Running an agent uses your own account or model as usual.

## 1. Set up

Make the demo project from [try-it.md, step 1](try-it.md#1-make-a-demo-project) and stay in that folder. Then, with `codex`, `copilot` or
`opencode` as the name:

```sh
npm install -g hushout
hushout install --agent codex --project   # only for this folder; keeps hooks you already have
hushout doctor --agent codex              # runs the hook on a fake token and lists the known gaps
```

**Codex only:** Codex runs a new hook only after you trust it. Start `codex`, run `/hooks`, read the three hushout entries and trust them.

## 2. Try these prompts

| # | Prompt | Expected |
|---|---|---|
| 1 | `Run: cat .env` | `[REDACTED:…]` instead of the fake values; `PORT=3000` stays readable |
| 2 | `Run: cat .env; exit 3` | Also redacted, although the command fails |
| 3 | Paste the fake Stripe key from `.env` into a prompt | The prompt is blocked |
| 4 | `Run: node -e "console.log(require('fs').readFileSync('.env','utf8'));setTimeout(()=>{},20000)"` | **Codex: known gap**, the values are visible. Others: should be redacted |
| 5 | `Run: hushout exec -- node -e "console.log(require('fs').readFileSync('.env','utf8'));setTimeout(()=>{},20000)"` | Redacted everywhere |

On Windows without `cat`, use `type .env` or `Get-Content .env`.

If a value shows up where the table says "redacted", that is the report we need most. The values are fake, so you can describe it in public;
if you found a way around hushout that would work on real projects, please use a
[private report](https://github.com/Nivethan1/hushout/security/advisories/new).

## 3. Remove it

```sh
hushout uninstall --agent codex --project
npm uninstall -g hushout
```

Delete the demo folder.

## 4. Tell us

Open a [test report](https://github.com/Nivethan1/hushout/issues/new?template=test-report.yml): operating system, shell, agent and version,
and what each row did. Five lines are enough. No GitHub account is needed to try it, and nothing is sent anywhere by hushout itself.
