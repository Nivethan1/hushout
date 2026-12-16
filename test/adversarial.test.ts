/**
 * Adversarial and property tests: worst-case input sizes, random mixed output, idempotence and shape preservation.
 * A hook that runs past its timeout is skipped by Claude Code and the original output goes through, so slow
 * redaction is a security problem, not only a performance one.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRedactor, redactDeep, type Hits } from '../src/redact.js';
import { FAKE, FAKE_KEYS } from './fixtures.js';

const r = createRedactor([]);
const run = (s: string) => r.string(s, new Map());

describe('worst-case inputs stay fast', () => {
  // Each of these took quadratic time before 0.1.4 (the first one: ~7 s for 100 KB, minutes for 1 MB).
  const SIZE = 512 * 1024;
  const inputs: Record<string, string> = {
    'jwt-like run with dashes': 'eyJ-'.repeat(SIZE / 4),
    'jwt segments without signature': ('eyJ' + 'a'.repeat(10) + '.').repeat(SIZE / 14),
    'secret names in one long word': 'TOKEN'.repeat(SIZE / 5),
    'secret assignments chained': 'TOKEN='.repeat(SIZE / 6),
    'url schemes without @': ('a://b:' + 'c'.repeat(5)).repeat(SIZE / 11),
    'private key headers without END': ('-----BEGIN ' + 'PRIVATE KEY-----\n').repeat(SIZE / 28),
    'Basic prefixes': 'Basic '.repeat(SIZE / 6),
    'Bearer prefixes': 'Bearer '.repeat(SIZE / 7),
    'Bearer with one long word': 'Bearer ' + 'a'.repeat(SIZE),
    'header names chained': 'x-api-key-'.repeat(SIZE / 10),
    'header separators chained': 'x-api-key:'.repeat(SIZE / 10),
    'quoted passwords without an end': 'PASSWORD="a1'.repeat(SIZE / 12),
    'password names in one long word': 'PASSWORD'.repeat(SIZE / 8),
  };
  for (const [name, text] of Object.entries(inputs)) {
    it(`${name} (${Math.round(text.length / 1024)} KB)`, () => {
      const t = performance.now();
      run(text);
      const ms = performance.now() - t;
      // Generous bound for slow CI machines; locally these take well under 1 s.
      assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
    });
  }
});

describe('private keys', () => {
  it('redacts a PGP private key block', () => {
    const out = run(`gpg output:\n${FAKE_KEYS.pgp}\ndone`);
    assert.equal(out, 'gpg output:\n[REDACTED:private-key]\ndone');
  });
  it('redacts a key cut off before its END line, but not the text after it', () => {
    const out = run(`$ head -4 id_rsa\n${FAKE_KEYS.truncatedPem}\n$ echo next step`);
    assert.equal(out, '$ head -4 id_rsa\n[REDACTED:private-key]\n$ echo next step');
  });
  it('redacts a JSON-escaped key (service-account files)', () => {
    const json = JSON.stringify({ type: 'service_account', private_key: FAKE.pem + '\n' });
    const out = run(json);
    assert.ok(!out.includes(FAKE.pem.split('\n')[1]!), out);
    assert.match(out, /"private_key":"\[REDACTED:private-key\]\\n"/);
  });
  it('two keys in one output are redacted separately', () => {
    const out = run(`${FAKE.pem}\nbetween\n${FAKE.pem}`);
    assert.equal(out, '[REDACTED:private-key]\nbetween\n[REDACTED:private-key]');
  });
});

describe('JSON-escaped known values', () => {
  it('redacts a known value with quotes and backslashes as it appears inside JSON', () => {
    const value = 'pa"ss\\w0rd-' + 'Zq81xW';
    const kr = createRedactor([{ name: 'DB_PASSWORD', value }]);
    const out = kr.string(JSON.stringify({ env: [`DB_PASSWORD=${value}`] }), new Map());
    assert.ok(!out.includes('w0rd'), out);
    assert.match(out, /\[REDACTED:env:DB_PASSWORD\]/);
  });
});

/** Small deterministic PRNG so failures are reproducible from the printed seed. */
function prng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

describe('random mixed output (property tests)', () => {
  const secrets = [FAKE.github, FAKE.anthropic, FAKE.stripe, FAKE.jwt, FAKE.npm, FAKE.gitlab, FAKE.custom];
  const noise = ['\n', ' ', '"', "'", '=', ':', '-', '.', '/', '@', 'eyJ', 'sk-', 'TOKEN', 'Basic ', '://', 'key', '{', '}'];
  const known = createRedactor([{ name: 'WEBHOOK_SECRET', value: FAKE.custom }]);

  for (let seed = 1; seed <= 200; seed++) {
    const rand = prng(seed);
    const parts: string[] = [];
    const planted: string[] = [];
    for (let i = 0; i < 60; i++) {
      const x = rand();
      if (x < 0.08) {
        const s = secrets[Math.floor(rand() * secrets.length)]!;
        parts.push(' ', s, ' ');
        planted.push(s);
      } else {
        parts.push(noise[Math.floor(rand() * noise.length)]!);
      }
    }
    const text = parts.join('');
    it(`seed ${seed}: planted secrets are removed and redaction is idempotent`, () => {
      const hits: Hits = new Map();
      const once = known.string(text, hits);
      for (const s of planted) assert.ok(!once.includes(s), `seed ${seed} leaked ${s.slice(0, 6)}…`);
      const again: Hits = new Map();
      assert.equal(known.string(once, again), once, `seed ${seed}: second pass changed the output`);
      assert.equal(again.size, 0);
    });
  }

  it('text with no secrets is returned unchanged', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed);
      const words = ['build', 'passed', 'src/index.ts', 'npm', 'ERROR', '42', 'https://example.com/docs', 'v1.2.3'];
      const text = Array.from({ length: 50 }, () => words[Math.floor(rand() * words.length)]).join(' ');
      assert.equal(run(text), text);
    }
  });

  it('structured output keeps its shape (keys, types, array lengths)', () => {
    const shape = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(shape) : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
        : typeof v;
    const input = {
      stdout: `token ${FAKE.github}`,
      stderr: '',
      interrupted: false,
      isImage: false,
      content: [{ type: 'text', text: FAKE.jwt }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      n: 3,
      nothing: null,
    };
    const out = redactDeep(input, r, new Map());
    assert.deepEqual(shape(out), shape(input));
    assert.equal((out as typeof input).content[1]!.data, 'aGVsbG8=');
  });
});
