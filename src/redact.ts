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

const SGR = /\x1b\[[0-9;:]*m/g;

export function withoutColors(text: string): string {
  return text.includes('\x1b') ? text.replace(SGR, '') : text;
}

// Matches arrive in order. Map their boundaries back to the original string so unrelated colours survive.
function colorOffsets(text: string) {
  const codes = text.matchAll(SGR);
  let next = codes.next();
  let offset = 0;
  return (index: number, start: boolean) => {
    while (!next.done && next.value.index < index + offset + Number(start)) {
      offset += next.value[0].length;
      next = codes.next();
    }
    return index + offset;
  };
}

function applyRule(text: string, rule: Rule, hits: Hits): string {
  const visible = withoutColors(text);
  const raw = visible === text ? undefined : colorOffsets(text);
  rule.re.lastIndex = 0;
  let out = '';
  let last = 0;
  for (const m of visible.matchAll(rule.re)) {
    const span = m.indices?.groups?.['s'];
    if (!span) continue;
    const [start, end] = span;
    const secret = visible.slice(start, end);
    if (PLACEHOLDER.test(secret) || (rule.accept && !rule.accept(secret))) continue;
    out += text.slice(last, raw ? raw(start, true) : start) + marker(rule.id);
    last = raw ? raw(end, false) : end;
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
  // encodeURIComponent throws on lone UTF-16 surrogates. Still match the original and JSON form.
  const wellFormed = value.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  const url = encodeURIComponent(wellFormed);
  forms.add(url);
  forms.add(url.replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
  forms.add(new URLSearchParams({ v: wellFormed }).toString().slice(2));
  for (const spelling of [...forms]) {
    forms.add(spelling.replace(/%[A-F0-9]{2}/g, (escape) => escape.toLowerCase()));
  }
  // As it appears inside a JSON string (`docker inspect`, config files): quotes, backslashes and newlines escaped.
  forms.add(JSON.stringify(value).slice(1, -1));
  if (value.length >= MIN_BASE64_SOURCE) {
    const bytes = Buffer.from(value, 'utf8');
    // Common shell pipelines include the line ending in the encoded bytes.
    for (const ending of ['\n', '\r\n']) forms.add(Buffer.from(value + ending).toString('base64'));
    const hex = bytes.toString('hex');
    forms.add(hex);
    forms.add(hex.toUpperCase());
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

const PREFIX = 8;
const hash = (t: string, i: number) =>
  (Math.imul(t.charCodeAt(i) ^ Math.imul(t.charCodeAt(i + 1), 0x9e35), 0x85eb) ^ Math.imul(t.charCodeAt(i + 2) ^ Math.imul(t.charCodeAt(i + 3), 0xc2b3), 0x27d5)) & 0x3ffff;

/**
 * Finds the few values worth searching for in a text. One pass looks up the first 8 characters at every position, so the cost hardly
 * depends on how many secrets are known. Without it, hundreds of values in several encodings could take longer than a hook may run,
 * and agents let the original output through then.
 */
function prefixIndex(variants: readonly KnownSecret[]): (text: string) => readonly KnownSecret[] {
  if (variants.length < 16) return () => variants;
  const maybe = new Uint8Array(0x40000);
  const prefixes = new Set<string>();
  for (const { value } of variants) {
    if (value.length < PREFIX) return () => variants;
    prefixes.add(value.slice(0, PREFIX));
    maybe[hash(value, 0)] = 1;
  }
  return (text) => {
    const found = new Set<string>();
    for (let i = 0; i <= text.length - PREFIX; i++) {
      if (!maybe[hash(text, i)]) continue;
      const prefix = text.slice(i, i + PREFIX);
      if (prefixes.has(prefix)) found.add(prefix);
    }
    return found.size ? variants.filter(({ value }) => found.has(value.slice(0, PREFIX))) : [];
  };
}

export function createRedactor(known: readonly KnownSecret[], rules: readonly Rule[] = RULES): Redactor {
  const variants = knownForms(known);
  const candidates = prefixIndex(variants);
  return {
    string(text, hits) {
      let out = text;
      // Exact known values and their encoded forms first, longest first.
      for (const k of candidates(text)) {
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

/** Tool output can use credentials as map keys. Keep both entries if two keys redact to the same marker. */
export function mapFields(
  value: Record<string, unknown>,
  key: (name: string) => string,
  field: (name: string, v: unknown) => unknown,
): Record<string, unknown> {
  let used: Set<string> | undefined;
  let suffix = 0;
  return Object.fromEntries(Object.entries(value).map(([name, v]) => {
    const clean = key(name);
    let unique = clean;
    if (clean !== name) {
      used ??= new Set(Object.keys(value));
      while (used.has(unique)) unique = clean + '#' + ++suffix;
      used.add(unique);
    }
    return [unique, field(name, v)];
  }));
}

/**
 * Redact strings in an arbitrary JSON value, preserving its shape.
 * Tool outputs are structured (Bash: {stdout, stderr, interrupted, isImage}; MCP: content blocks),
 * and Claude Code requires a replacement to match the original shape.
 */
export function redactDeep(value: unknown, r: Redactor, hits: Hits): unknown {
  if (typeof value === 'string') return r.string(value, hits);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, r, hits));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return mapFields(obj, (k) => r.string(k, hits), (k, v) =>
      k === 'data' && obj['type'] === 'image' && typeof v === 'string' ? v : redactDeep(v, r, hits),
    );
  }
  return value;
}

// When redaction failed we cannot tell which arbitrary map keys are safe to echo.
const OUTPUT_FIELDS = new Set(['stdout', 'stderr', 'interrupted', 'isImage', 'content', 'type', 'text', 'data', 'mimeType', 'isError']);

/** Withhold string values and unknown field names, retaining the Bash and MCP envelope. */
export function withholdDeep(value: unknown, message: string): unknown {
  if (typeof value === 'string') return message;
  if (Array.isArray(value)) return value.map((v) => withholdDeep(v, message));
  if (value && typeof value === 'object') {
    return mapFields(value as Record<string, unknown>, (k) => OUTPUT_FIELDS.has(k) ? k : marker('withheld'),
      (_, v) => withholdDeep(v, message),
    );
  }
  return value;
}

export function summarize(hits: Hits): string {
  return [...hits.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => (n > 1 ? `${id} ×${n}` : id))
    .join(', ');
}
