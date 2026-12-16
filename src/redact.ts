import { Buffer } from 'node:buffer';
import { RULES, type Rule } from './rules.js';
import type { KnownSecret } from './secrets.js';

export type Hits = Map<string, number>;

export interface Redactor {
  /** Redact one string. Adds rule/variable ids to `hits`. */
  string(text: string, hits: Hits): string;
}

const marker = (id: string) => `[REDACTED:${id}]`;

/** Values that are placeholders or code, not credentials: `${VAR}`, `$VAR`, `<token>`, `PASSWORD`, `xxxx`, `****`. */
const PLACEHOLDER =
  /^(\$\{[^}]*\}|\$\(?[A-Za-z_][A-Za-z0-9_]*\)?|%[A-Za-z_]+%|<[^>]*>|\{\{[^}]*\}\}|\[REDACTED:.*|(?:your[_-]?)?(?:password|passwd|pass|secret|token|api[_-]?key|changeme|example)s?|x{4,}|\*{3,}|\.{3,})$/i;

function bump(hits: Hits, id: string, n = 1) {
  hits.set(id, (hits.get(id) ?? 0) + n);
}

function applyRule(text: string, rule: Rule, hits: Hits): string {
  rule.re.lastIndex = 0;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(rule.re)) {
    const span = m.indices?.groups?.['s'];
    if (!span) continue;
    const [start, end] = span;
    const secret = text.slice(start, end);
    if (PLACEHOLDER.test(secret) || (rule.accept && !rule.accept(secret))) continue;
    out += text.slice(last, start) + marker(rule.id);
    last = end;
    bump(hits, rule.id);
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Known values shorter than this get no base64 forms: a short encoded string could match by chance. */
export const MIN_BASE64_SOURCE = 8;

/**
 * Other spellings of a known value that tools print: JSON-escaped, URL-encoded (connection strings, logs; both the
 * `encodeURIComponent` and the stricter RFC 3986 form) and base64/base64url (Kubernetes secrets, `| base64`).
 */
export function encodedForms(value: string): string[] {
  const forms = new Set<string>();
  const url = encodeURIComponent(value);
  forms.add(url);
  forms.add(url.replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
  // As it appears inside a JSON string (`docker inspect`, config files): quotes, backslashes and newlines escaped.
  forms.add(JSON.stringify(value).slice(1, -1));
  if (value.length >= MIN_BASE64_SOURCE) {
    const bytes = Buffer.from(value, 'utf8');
    forms.add(bytes.toString('base64'));
    forms.add(bytes.toString('base64').replace(/=+$/, ''));
    forms.add(bytes.toString('base64url'));
  }
  forms.delete(value);
  return [...forms];
}

/** Known values and their encoded forms, longest first. */
export function knownForms(known: readonly KnownSecret[]): KnownSecret[] {
  return known
    .flatMap((k) => [k, ...encodedForms(k.value).map((value) => ({ name: k.name, value }))])
    .sort((a, b) => b.value.length - a.value.length);
}

export function createRedactor(known: readonly KnownSecret[], rules: readonly Rule[] = RULES): Redactor {
  const variants = knownForms(known);
  return {
    string(text, hits) {
      let out = text;
      // Exact known values and their encoded forms first, longest first.
      for (const k of variants) {
        if (!out.includes(k.value)) continue;
        const parts = out.split(k.value);
        bump(hits, `env:${k.name}`, parts.length - 1);
        out = parts.join(marker(`env:${k.name}`));
      }
      for (const rule of rules) out = applyRule(out, rule, hits);
      return out;
    },
  };
}

/**
 * Redact every string leaf of an arbitrary JSON value, preserving its shape.
 * Tool outputs are structured (Bash: {stdout, stderr, interrupted, isImage}; MCP: content blocks),
 * and Claude Code requires a replacement to match the original shape.
 */
export function redactDeep(value: unknown, r: Redactor, hits: Hits): unknown {
  if (typeof value === 'string') return r.string(value, hits);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, r, hits));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Never touch binary payloads (images are base64 and can't contain readable secrets we'd want to keep).
      out[k] = k === 'data' && (value as Record<string, unknown>)['type'] === 'image' ? v : redactDeep(v, r, hits);
    }
    return out;
  }
  return value;
}

/** Replace every string leaf with `message`, preserving shape. Used when failing closed. */
export function withholdDeep(value: unknown, message: string): unknown {
  if (typeof value === 'string') return message;
  if (Array.isArray(value)) return value.map((v) => withholdDeep(v, message));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withholdDeep(v, message)]));
  }
  return value;
}

export function summarize(hits: Hits): string {
  return [...hits.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => (n > 1 ? `${id} ×${n}` : id))
    .join(', ');
}
