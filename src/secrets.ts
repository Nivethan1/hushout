/**
 * Collects the *exact* secret values present on this machine so they can be
 * redacted even when they don't match any known pattern (custom tokens,
 * database passwords, webhook secrets, ...).
 *
 * Sources:
 *  - `.env*` files in the working directory and up to MAX_PARENT_DEPTH parents
 *  - `~/.npmrc` auth tokens, `~/.pypirc` passwords
 *  - environment variables of the hook process (inherited from the agent)
 *
 * Only values that look secret are kept: either the variable name says so
 * (KEY, TOKEN, SECRET, PASSWORD, ...) or the value is long and high-entropy.
 * This keeps `NODE_ENV=production` or `PORT=3000` from being redacted everywhere.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface KnownSecret {
  name: string; // variable name, e.g. STRIPE_WEBHOOK_SECRET
  value: string;
}

const MAX_PARENT_DEPTH = 6;
const MIN_LENGTH = 8;
// Lines of a multi-line secret (e.g. a PEM body) are also matched on their own when at least this long.
const MIN_LINE_LENGTH = 20;
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|DSN|DATABASE_URL|CONNECTION_STRING|(^|_)(PWD|PASS|AUTH)($|_))/i;
const PUBLIC_NAME = /(PUBLIC|PUBLISHABLE|_URL$|_HOST$|_PORT$|_PATH$|_DIR$|_FILE$|_ENV$|_MODE$|_LEVEL$|_ID$)/i;
export const ENV_FILE = /^\.env(\..+)?$/;
export const TEMPLATE_FILE = /\.(example|sample|template|dist|defaults?)$/i;

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Decide whether a NAME=value pair should be treated as a secret. */
export function looksSecret(name: string, value: string, allowEntropy = true): boolean {
  if (value.length < MIN_LENGTH) return false;
  if (/^(true|false|null|undefined|production|development|staging|test|localhost)$/i.test(value)) return false;
  if (/^https?:\/\/[^@\s]+$/i.test(value)) return false; // plain URL without credentials
  if (/^[\d.,:-]+$/.test(value)) return false; // numbers, versions, dates, ports
  if (value.includes(' ') && !SECRET_NAME.test(name)) return false; // prose
  // Paths are never credentials (a *_CREDENTIALS path points at a file; the file is the secret).
  if (/^([~.]?[/\\]|[A-Za-z]:[/\\])/.test(value)) return false;
  // Dotted identifiers (com.example.app) are not credentials unless the name says so.
  if (/^[A-Za-z][\w-]*(\.[A-Za-z][\w-]*)+$/.test(value) && !SECRET_NAME.test(name)) return false;
  // Public by name (publishable keys, URLs, hosts). Passwords inside URLs are still caught by the url-password rule.
  if (PUBLIC_NAME.test(name)) return false;
  if (SECRET_NAME.test(name)) return true;
  return allowEntropy && !value.includes(' ') && value.length >= 20 && entropy(value) >= 3.5;
}

/**
 * Minimal dotenv parser: KEY=VALUE, optional `export`, quotes, inline comments,
 * and quoted values that continue over several lines (e.g. PEM private keys).
 */
export function parseDotenv(text: string): KnownSecret[] {
  const out: KnownSecret[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    let value = m[2]!;
    const q = value[0];
    const isQuote = q === '"' || q === "'" || q === '`';
    if (isQuote && value.indexOf(q, 1) > 0) {
      value = value.slice(1, value.indexOf(q, 1));
    } else if (isQuote && findClosingLine(lines, i + 1, q) !== -1) {
      // The quoted value continues until the first line containing the closing quote.
      const close = findClosingLine(lines, i + 1, q);
      const rest = lines.slice(i + 1, close + 1);
      const last = rest[rest.length - 1]!;
      rest[rest.length - 1] = last.slice(0, last.indexOf(q));
      value = [value.slice(1), ...rest].join('\n');
      i = close;
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (value) out.push({ name, value });
  }
  return out;
}

function findClosingLine(lines: string[], from: number, quote: string): number {
  for (let j = from; j < lines.length; j++) {
    if (lines[j]!.includes(quote)) return j;
  }
  return -1;
}

function readIfFile(path: string, onUnreadable?: (path: string) => void): string | undefined {
  try {
    if (statSync(path).isFile()) return readFileSync(path, 'utf8');
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) onUnreadable?.(path);
  }
  return undefined;
}

/** All `.env*` files (excluding templates) in `dir`. */
function envFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => ENV_FILE.test(f) && !TEMPLATE_FILE.test(f))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

export interface CollectOptions {
  cwd: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Called for a file that exists but can't be read, so its values can't be recognised. */
  onUnreadable?: (path: string) => void;
}

export function collectKnownSecrets(opts: CollectOptions): KnownSecret[] {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const found: KnownSecret[] = [];

  // 1. .env files from cwd upwards
  let dir = resolve(opts.cwd);
  for (let i = 0; i <= MAX_PARENT_DEPTH; i++) {
    for (const file of envFilesIn(dir)) {
      const text = readIfFile(file, opts.onUnreadable);
      if (text) found.push(...parseDotenv(text));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. package-manager credentials in the home directory
  const npmrc = readIfFile(join(home, '.npmrc'), opts.onUnreadable);
  if (npmrc) {
    for (const m of npmrc.matchAll(/_(?:authToken|auth|password)\s*=\s*(\S+)/g)) {
      found.push({ name: 'NPM_AUTH_TOKEN', value: m[1]!.replace(/^["']|["']$/g, '') });
    }
  }
  const pypirc = readIfFile(join(home, '.pypirc'), opts.onUnreadable);
  if (pypirc) {
    for (const m of pypirc.matchAll(/^\s*password\s*[:=]\s*(\S+)/gim)) {
      found.push({ name: 'PYPI_PASSWORD', value: m[1]! });
    }
  }

  // 3. environment variables inherited by the hook
  // Name-based only: entropy would flag PATH-like values.
  const fromEnv = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value && looksSecret(name, value, false)) {
      found.push({ name, value });
      fromEnv.add(value);
    }
  }

  // Each long line of a multi-line value, so one line shown by grep or head is still redacted.
  for (const s of [...found]) {
    if (!s.value.includes('\n')) continue;
    for (const line of s.value.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_LINE_LENGTH) found.push({ name: s.name, value: trimmed });
    }
  }

  // Keep only secret-looking values, dedupe, longest first so that a secret
  // containing another secret is replaced as a whole.
  const seen = new Set<string>();
  return found
    .filter((s) => !s.value.startsWith('${') && (fromEnv.has(s.value) || looksSecret(s.name, s.value)))
    .filter((s) => (seen.has(s.value) ? false : (seen.add(s.value), true)))
    .sort((a, b) => b.value.length - a.value.length);
}
