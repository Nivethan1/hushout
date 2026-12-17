import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRedactor, redactDeep, type Hits } from '../src/redact.js';
import { FAKE } from './fixtures.js';

const r = createRedactor([]);
const red = (s: string) => {
  const hits: Hits = new Map();
  return { out: r.string(s, hits), hits };
};

describe('pattern rules', () => {
  const cases: [string, string, string][] = [
    ['github-token', `token: ${FAKE.github}`, FAKE.github],
    ['github-pat', FAKE.githubPat, FAKE.githubPat],
    ['anthropic-key', `ANTHROPIC_API_KEY=${FAKE.anthropic}`, FAKE.anthropic],
    ['openai-key', `key ${FAKE.openai} end`, FAKE.openai],
    ['aws-access-key-id', `id=${FAKE.awsId}`, FAKE.awsId],
    ['aws-secret-access-key', `aws_secret_access_key = ${FAKE.awsSecret}`, FAKE.awsSecret],
    ['stripe-key', FAKE.stripe, FAKE.stripe],
    ['slack-token', FAKE.slack, FAKE.slack],
    ['google-api-key', FAKE.google, FAKE.google],
    ['gitlab-pat', `token: ${FAKE.gitlab}`, FAKE.gitlab],
    ['npm-token', `//registry.npmjs.org/:_authToken=${FAKE.npm}`, FAKE.npm],
    ['supabase-secret-key', FAKE.supabaseSecret, FAKE.supabaseSecret],
    ['jwt', `Authorization: Bearer ${FAKE.jwt}`, FAKE.jwt],
    ['private-key', `key:\n${FAKE.pem}\nafter`, FAKE.pem],
  ];
  for (const [id, input, secret] of cases) {
    it(`redacts ${id}`, () => {
      const { out, hits } = red(input);
      assert.ok(!out.includes(secret), out);
      assert.ok(hits.size > 0);
    });
  }

  it('redacts only the password in a connection URL', () => {
    const { out } = red(`DATABASE_URL=postgres://app_user:${FAKE.dbPassword}@db.example.com:5432/app`);
    assert.equal(out, 'DATABASE_URL=postgres://app_user:[REDACTED:url-password]@db.example.com:5432/app');
  });

  it('matches visible credentials without changing surrounding colour codes', () => {
    const color = '\x1b[1;32m';
    const reset = '\x1b[0m';
    const wrap = (s: string) => color + s + reset;
    const line = 'Bearer ' + wrap(FAKE.custom) + ' x-api-key: ' + wrap(FAKE.custom);
    const marker = wrap('[REDACTED:auth-header]');
    assert.equal(red(line).out, 'Bearer ' + marker + ' x-api-key: ' + marker);
    assert.equal(red(wrap('build passed')).out, wrap('build passed'));
  });

  it('redacts every password in a list of connection URLs without spaces', () => {
    const first = 'redis://u:' + FAKE.dbPassword + '@a';
    const second = 'redis://b:' + FAKE.custom + '@c';
    const { out, hits } = red(first + ',' + second);
    assert.equal(out, 'redis://u:[REDACTED:url-password]@a,redis://b:[REDACTED:url-password]@c');
    assert.equal(hits.get('url-password'), 2);
  });

  it('redacts secret-named assignments with credential-like values', () => {
    const { out } = red('WEBHOOK_' + 'SECRET="' + 'a1b2c3d4' + 'e5f6g7h8"');
    assert.ok(out.includes('[REDACTED:secret-assignment]'), out);
  });

  it('keeps surrounding text intact', () => {
    const { out } = red(`before ${FAKE.github} after`);
    assert.equal(out, 'before [REDACTED:github-token] after');
  });
});

describe('headers and quoted passwords', () => {
  const token = 'q7Rz' + 'M2kV9pLx' + '4TbN8wYc3';
  it('redacts opaque tokens in Bearer and key headers', () => {
    for (const s of [`Authorization: Bearer ${token}`, `> authorization: bearer ${token}`, `{"Authorization":"Bearer ${token}"}`, `x-api-key: ${token}`, `"X-Auth-Token": "${token}"`, `Api-Key:${token}`]) {
      const { out } = red(s);
      assert.ok(out.includes('[REDACTED:auth-header]') && !out.includes(token), `${s} -> ${out}`);
    }
  });

  it('redacts quoted passwords with symbols', () => {
    const pw = 'Tr0ub4dor' + '&3xyz!';
    for (const s of [`"password": "${pw}"`, `DB_PASSWORD='${pw}'`, `clientSecret = "${pw}"`]) {
      const { out } = red(s);
      assert.ok(out.includes('[REDACTED:quoted-password]') && !out.includes(pw), `${s} -> ${out}`);
    }
  });

  it('leaves text and code about them alone', () => {
    for (const s of [
      'Use a Bearer token in the Authorization header',
      'Bearer authentication-scheme-description',
      'Authorization: Bearer $TOKEN_2',
      'Authorization: Bearer ${process.env.TOKEN2}',
      'x-api-key: YOUR_API_KEY_HERE',
      'token: string | undefined',
      '"password": "${env.DB_PASSWORD_2}"',
      'password: "{{vault.db1.password}}"',
      '"password": "string"',
      'passwordField = "input[name=password1]" ',
      '"type": "password", "minLength": 12',
      'max-token: 4096',
    ]) {
      assert.equal(red(s).out, s);
    }
  });
});

describe('paging cursors', () => {
  const cursor = 'CAUQ' + 'AA1b2c3d4e5f6g7h8';
  it('are left alone, because an agent needs them to fetch the next page', () => {
    for (const s of [`"nextPageToken":"${cursor}"`, `next_page_token=${cursor}`, `"NextToken": "${cursor}"`, `NextContinuationToken: ${cursor}`, `?pageToken=${cursor}&x=1`]) {
      assert.equal(red(s).out, s);
    }
  });

  it('do not hide names that only look similar, or a value known from .env', () => {
    for (const name of ['NEXT_TOKEN=', 'PAGE_ACCESS_TOKEN=', 'my_page_token=', 'nextPageTokenSecret: ', 'FB_PAGE_TOKEN=']) {
      assert.ok(red(name + cursor).out.includes('[REDACTED:secret-assignment]'), name);
    }
    assert.ok(!createRedactor([{ name: 'X_SECRET', value: cursor }]).string(`nextPageToken=${cursor}`, new Map()).includes(cursor));
  });
});

describe('false positives', () => {
  const benign = [
    'NODE_ENV=production',
    'glpat-short',
    'PORT=3000',
    'const password: string = getPassword()',
    'function getToken(): Promise<string> {',
    'postgres://localhost:5432/app',
    'https://example.com/path?x=1',
    `VITE_SUPABASE_PUBLISHABLE_KEY=${FAKE.supabasePublishable}`,
    'git commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39',
    'AUTHOR_EMAIL=dev1234567890@example.com',
    'sha256-Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0z',
    // placeholders and code found while dogfooding on real transcripts
    '// scheme://user:PASSWORD@host',
    'DATABASE_URL=postgres://app_user:${FAKE.dbPassword}@db.example.com/app',
    'redis://default:$REDIS_PASSWORD@cache:6379',
    'postgres://user:<password>@localhost/db',
    'already redacted: postgres://u:[REDACTED:url-password]@h/db',
  ];
  for (const s of benign) {
    it(`leaves alone: ${s.slice(0, 50)}`, () => assert.equal(red(s).out, s));
  }
});

describe('exact known values', () => {
  it('redacts values with no recognisable pattern', () => {
    const rk = createRedactor([{ name: 'STRIPE_WEBHOOK_SECRET', value: FAKE.custom }]);
    const hits: Hits = new Map();
    const out = rk.string(`echo ${FAKE.custom} | base64; again ${FAKE.custom}`, hits);
    assert.ok(!out.includes(FAKE.custom));
    assert.equal(hits.get('env:STRIPE_WEBHOOK_SECRET'), 2);
  });

  it('replaces the longest value first when one contains another', () => {
    const rk = createRedactor([
      { name: 'LONG_TOKEN', value: 'abcd1234efgh5678ijkl' },
      { name: 'SHORT_TOKEN', value: 'abcd1234' },
    ]);
    const out = rk.string('x abcd1234efgh5678ijkl y abcd1234 z', new Map());
    assert.equal(out, 'x [REDACTED:env:LONG_TOKEN] y [REDACTED:env:SHORT_TOKEN] z');
  });
});

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('encoded forms of known values', () => {
  const rk = createRedactor([
    { name: 'DB_PASSWORD', value: FAKE.dbPassword },
    { name: 'STRIPE_WEBHOOK_SECRET', value: FAKE.custom },
    { name: 'PIN', value: 'abc1234' },
  ]);
  const run = (s: string) => {
    const hits: Hits = new Map();
    return { out: rk.string(s, hits), hits };
  };

  it('redacts the URL-encoded form', () => {
    const { out, hits } = run(`GET /login?pw=${encodeURIComponent(FAKE.dbPassword)} 200`);
    assert.equal(out, 'GET /login?pw=[REDACTED:env:DB_PASSWORD] 200');
    assert.equal(hits.get('env:DB_PASSWORD'), 1);
  });

  it('redacts base64 and base64url forms (Kubernetes secrets, `| base64`)', () => {
    const value = b64(FAKE.custom);
    const { out } = run(`data:\n  webhook: ${value}\n  url: ${Buffer.from(FAKE.custom).toString('base64url')}`);
    assert.ok(!out.includes(value.replace(/=+$/, '')), out);
    assert.equal(out, 'data:\n  webhook: [REDACTED:env:STRIPE_WEBHOOK_SECRET]\n  url: [REDACTED:env:STRIPE_WEBHOOK_SECRET]');
  });

  it('gives values shorter than MIN_BASE64_SOURCE no base64 forms', () => {
    const text = `unrelated ${b64('abc1234')}`;
    assert.equal(run(text).out, text);
  });
});

describe('basic-auth rule', () => {
  it('redacts an HTTP Basic credential (curl -v)', () => {
    const { out } = red(`> Authorization: Basic ${b64('deploy:' + FAKE.dbPassword)}\n> Accept: */*`);
    assert.equal(out, '> Authorization: Basic [REDACTED:basic-auth]\n> Accept: */*');
  });

  it('redacts Docker config.json auth values, including an empty user', () => {
    const { out } = red(`{"auths":{"ghcr.io":{"auth":"${b64('ci-bot:' + FAKE.github)}"},"x.io":{"auth": "${b64(':' + FAKE.custom)}"}}}`);
    assert.equal(out, '{"auths":{"ghcr.io":{"auth":"[REDACTED:basic-auth]"},"x.io":{"auth": "[REDACTED:basic-auth]"}}}');
  });

  const benign = [
    'Basic authentication is supported',
    'Basic usage: hushout redact < file',
    `Authorization: Basic ${b64('username')}`, // no colon: not a credential pair
    `"auth": "${b64('this is not a pair')}"`,
    'Authorization: Basic $BASIC_AUTH',
  ];
  for (const s of benign) {
    it(`leaves alone: ${s.slice(0, 50)}`, () => assert.equal(red(s).out, s));
  }
});

describe('cases found with the secret-redaction test table', () => {
  it('redacts a URL password without a user name', () => {
    assert.equal(red(`redis://:${FAKE.custom}@cache:6379/0`).out, 'redis://:[REDACTED:url-password]@cache:6379/0');
  });
  it('redacts secrets in JSON inside a JSON string, at any depth', () => {
    const inner = JSON.stringify({ refresh_token: FAKE.custom, n: 1 });
    const once = red(JSON.stringify({ body: inner })).out;
    assert.deepEqual(JSON.parse(JSON.parse(once).body), { refresh_token: '[REDACTED:secret-assignment]', n: 1 });
    assert.ok(!red(JSON.stringify({ a: JSON.stringify({ body: inner }) })).out.includes(FAKE.custom));
  });
  it('redacts names that end in _PAT', () => {
    assert.equal(red(`NOTION_PAT=${FAKE.custom}`).out, 'NOTION_PAT=[REDACTED:secret-assignment]');
  });
  for (const s of ['SOME_PATH=/usr/lib/node20/bin', 'FILE_PATTERN=src-2026-12-release', 'ws://:8080/socket', 'http://localhost:8080/a@b', 'XPAT=abcdef1234567'])
    it(`leaves alone: ${s}`, () => assert.equal(red(s).out, s));
});

describe('redactDeep', () => {
  it('keeps distinct entries when secret keys redact to the same marker', () => {
    const marker = '[REDACTED:github-token]';
    const data = { [FAKE.github]: 1, [FAKE.github + 'a']: 2, [marker]: 3, ['__proto__']: true };
    const hits: Hits = new Map();
    assert.deepEqual(redactDeep(data, r, hits), { [marker + '#1']: 1, [marker + '#2']: 2, [marker]: 3, ['__proto__']: true });
    assert.equal(hits.get('github-token'), 2);
  });

  it('preserves the Bash output shape and non-string fields', () => {
    const resp = { stdout: `GITHUB_TOKEN=${FAKE.github}\n`, stderr: '', interrupted: false, isImage: false };
    const hits: Hits = new Map();
    const out = redactDeep(resp, r, hits) as typeof resp;
    assert.deepEqual(Object.keys(out), Object.keys(resp));
    assert.equal(out.interrupted, false);
    assert.equal(out.isImage, false);
    assert.ok(!out.stdout.includes(FAKE.github));
  });

  it('checks nested text when image data is an object', () => {
    const block = { type: 'image', data: { caption: FAKE.github } };
    assert.deepEqual(redactDeep(block, r, new Map()), { type: 'image', data: { caption: '[REDACTED:github-token]' } });
  });

  it('handles MCP content blocks and leaves image data alone', () => {
    const img = { type: 'image', data: 'iVBORw0KGgo' + 'A'.repeat(50), mimeType: 'image/png' };
    const resp = [{ type: 'text', text: FAKE.stripe }, img];
    const out = redactDeep(resp, r, new Map()) as [{ text: string }, typeof img];
    assert.equal(out[0].text, '[REDACTED:stripe-key]');
    assert.deepEqual(out[1], img);
  });
});
