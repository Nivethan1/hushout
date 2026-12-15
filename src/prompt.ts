/**
 * UserPromptSubmit: keep secrets in what the USER sends from reaching the model.
 *
 * Two gaps the tool hooks can't see:
 * 1. Secret values typed or pasted into a prompt.
 * 2. Files attached with `@` (e.g. `@.env`): Claude Code adds their content "without any tool call", so no PreToolUse or
 *    PostToolUse hook runs. Verified on Claude Code 2.1.339: `@.env` put the value in the reply and the transcript.
 *
 * Claude Code lets this hook block a prompt or add context, but not rewrite it, so the protective choice is to block.
 * A blocked prompt is never sent to the model (verified: 0 turns, 0 tokens), but Claude Code may still keep it in local files
 * (transcript queue, prompt history). That is documented, not hidden.
 *
 * Mode, from HUSHOUT_PROMPT_SCAN: "block" (default), "warn" (send it, tell the model not to repeat it) or "off".
 */
import { basename } from 'node:path';
import { createRedactor, redactDeep, type Hits } from './redact.js';
import { collectKnownSecrets, ENV_FILE, TEMPLATE_FILE } from './secrets.js';

export type PromptScanMode = 'block' | 'warn' | 'off';

export function promptScanMode(env: NodeJS.ProcessEnv): PromptScanMode {
  const v = (env['HUSHOUT_PROMPT_SCAN'] ?? '').trim().toLowerCase();
  return v === 'warn' || v === 'off' ? v : 'block';
}

const SECRET_BASENAMES = new Set(['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.pgpass', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
const SECRET_EXTENSION = /\.(pem|key|p12|pfx|jks|keystore)$/i;

function isSecretFile(path: string): boolean {
  const norm = path.replace(/\\/g, '/');
  const name = basename(norm);
  if (ENV_FILE.test(name)) return !TEMPLATE_FILE.test(name);
  if (SECRET_BASENAMES.has(name)) return true;
  if (name === 'credentials' && /(^|\/)\.aws\/credentials$/.test(norm)) return true;
  if (name === 'config.json' && /(^|\/)\.docker\/config\.json$/.test(norm)) return true;
  return SECRET_EXTENSION.test(name) && !/\.pub$/i.test(name);
}

/** Paths of secret files attached with `@` in a prompt (e.g. `@.env`, `@"config/.env.local"`, `@~/.npmrc`). */
export function secretFileMentions(prompt: string): string[] {
  const out: string[] = [];
  for (const m of prompt.matchAll(/(?:^|[\s(["'`])@(?:"([^"\r\n]+)"|([^\s"'`()<>]+))/g)) {
    let p = (m[1] ?? m[2] ?? '').replace(/#.*$/, ''); // drop line ranges like #L1-5
    p = p.replace(/[,;:!?)\]]+$/, '');
    if (p.length > 1 && p.endsWith('.') && !/^\.+$/.test(p)) p = p.slice(0, -1); // sentence-final dot: "see @.env."
    if (p && isSecretFile(p)) out.push(p);
  }
  return [...new Set(out)];
}

export interface PromptScan {
  mode: PromptScanMode;
  /** Rules and variable names found in the prompt text. */
  hits: Hits;
  /** Secret files mentioned with `@`. */
  files: string[];
}

/** Shared by every agent: what a prompt would leak. Empty when scanning is off. */
export function scanPrompt(prompt: string, cwd: string, env: NodeJS.ProcessEnv, home?: string): PromptScan {
  const mode = promptScanMode(env);
  const hits: Hits = new Map();
  if (mode === 'off') return { mode, hits, files: [] };
  try {
    redactDeep(prompt, createRedactor(collectKnownSecrets({ cwd, env, home })), hits);
  } catch {
    /* the @-file check still applies */
  }
  return { mode, hits, files: secretFileMentions(prompt) };
}
