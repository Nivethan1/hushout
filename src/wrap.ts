/**
 * EXPERIMENTAL, opt-in (HUSHOUT_WRAP_SECRET_COMMANDS=1): make a failing Bash command that touches secret sources reach
 * redaction anyway.
 *
 * Why: Claude Code only lets hooks replace the output of tool calls that SUCCEED. `cat .env; exit 1` fails, so its output
 * reaches the model unredacted. A PreToolUse hook may rewrite the command (`updatedInput`), so hushout runs it in a
 * subshell that always succeeds and reports the real exit status as text:
 *
 *     ( cat .env; exit 1 ) || echo "[hushout: command failed with exit status 1]"
 *
 * The output then goes through PostToolUse like any successful call. Verified live on Claude Code 2.1.339 (Windows):
 * the value never reached the model or the transcript, and the model still reported the failure.
 *
 * Trade-offs, why this is opt-in and narrow:
 * - Claude Code re-checks permissions against the REWRITTEN command and can't statically analyse it, so allow rules such as
 *   `Bash(cat:*)` no longer match: expect an approval prompt (headless: a denial) for wrapped commands.
 * - Deny rules are checked against the rewritten command too. Rules for a single command inside it still match (`Bash(cat .env*)`), but
 *   a rule that names a whole compound command (`Bash(cat .env; exit 3)`) doesn't (observed on 2.1.348).
 * - The subshell doesn't keep `cd`/`export` for later commands, and Claude Code sees exit status 0 (the real one is in the text).
 * - Only single-line commands that mention a secret source are wrapped. Comments, heredocs, background jobs and multi-line
 *   commands are left alone, because wrapping them could change what they do.
 */

const STATUS_TEXT = '[hushout: command failed with exit status';

/** Files and commands whose output is likely to contain secrets. */
const SECRET_SOURCE = new RegExp(
  [
    String.raw`(?:^|[\s'"=<>/;|&(])\.env(?:\.[\w.-]+)?(?=$|[\s'";|&)<>])`, // .env, .env.local, path/.env
    String.raw`(?:^|[;&|(]\s*|\s)(?:printenv|env|set)(?=$|\s*[;&|)])`, // bare `env`, `printenv`, `set` dumps
    String.raw`\bprintenv\s+\w`,
    String.raw`\.(?:npmrc|pypirc|netrc|git-credentials|pgpass)\b`,
    String.raw`\.aws/credentials\b`,
    String.raw`\.docker/config\.json\b`,
    String.raw`\bdocker\s+(?:inspect|compose\s+config)\b`,
  ].join('|'),
);

export function mentionsSecretSource(command: string, secretNames: readonly string[] = []): boolean {
  if (SECRET_SOURCE.test(command)) return true;
  return secretNames.some((n) => /^\w+$/.test(n) && new RegExp(String.raw`\$\{?${n}\b`).test(command));
}

/** The wrapped command, or undefined when this command should run unchanged. */
export function wrapCommand(command: unknown, secretNames: readonly string[] = []): string | undefined {
  if (typeof command !== 'string') return undefined;
  const c = command.trim();
  if (!c || c.includes(STATUS_TEXT)) return undefined; // empty or already wrapped
  if (/[\r\n]/.test(c)) return undefined; // multi-line: Claude Code refuses the rewrite, and heredocs would break
  if (c.includes('#')) return undefined; // a comment would swallow the closing parenthesis
  if (c.includes('<<')) return undefined; // heredoc
  if (/(?:^|[^&])&\s*$/.test(c)) return undefined; // trailing `&`: a background job
  if (!mentionsSecretSource(c, secretNames)) return undefined;
  return `( ${c} ) || echo "${STATUS_TEXT} $?]"`;
}
