import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { patchMarkers } from '../src/agents/codex.js';
import { runHook } from '../src/hook.js';
import { createRedactor, knownForms } from '../src/redact.js';
import { StreamRedactor } from '../src/stream.js';
import { PAYLOADS } from './agent-payloads.js';
import { FAKE } from './fixtures.js';

const home = mkdtempSync(join(tmpdir(), 'hushout-guard-'));
const cwd = join(home, 'project');
mkdirSync(cwd);
const codex = (tool_response: unknown) =>
  runHook({ ...PAYLOADS.codex('', cwd), tool_name: 'mcp__lab__read', tool_response }, {}, home, 'codex').output as
    { decision: string; reason: string } | undefined;

it('Codex checks opaque credential fields in structured responses without hiding cursors', () => {
  const cursor = 'cursorValue1234567';
  const response = { structuredContent: [{ access_token: FAKE.custom, nextPageToken: cursor }] };
  const result = codex(response);
  assert.equal(result?.decision, 'block');
  assert.ok(!JSON.stringify(result).includes(FAKE.custom));
  assert.ok(result.reason.includes(cursor));
  assert.equal(codex({ nextPageToken: cursor, public_id: FAKE.custom, password: '$PASSWORD' }), undefined);
});

it('Codex redacts credential keys and keeps both entries when two keys redact to the same name', () => {
  const result = codex({ [FAKE.github]: 'one', [FAKE.github + 'A']: 'two' });
  assert.equal(result?.decision, 'block');
  assert.ok(!JSON.stringify(result).includes(FAKE.github));
  assert.match(result.reason, /"\[REDACTED:github-token\]":"one"/);
  assert.match(result.reason, /"\[REDACTED:github-token\]#\d+":"two"/);
});

it('a field name equal to a weak known value does not cost the rest of a Codex result', () => {
  const tool_response = { services: { postgres: { status: 'healthy' }, web: { port: 80 } } };
  const result = runHook({ ...PAYLOADS.codex('', cwd), tool_name: 'mcp__lab__read', tool_response }, { DB_PASSWORD: 'postgres' }, home, 'codex').output as { reason: string };
  assert.ok(!result.reason.includes('postgres'));
  assert.ok(result.reason.includes('healthy') && result.reason.includes('"port":80'));
});

// A report that only named where credentials come from was blocked as a prompt (2026-12-17). All of it is synthetic.
const references = ['config.db1.password', 'settings.auth2.api_key', 'process.env.DB1_PASSWORD'.replace('DB1_', 'db1.'), 'src/auth1/keys.ts', './lib/oauth2/token.test.ts', 'docs/step2/setup.md'];
it('code references after a credential name are not credentials', () => {
  const r = createRedactor([]);
  for (const ref of references) {
    for (const text of [`password: ${ref}`, `api_key=${ref}`, `{"password":"${ref}"}`]) {
      assert.equal(r.string(text, new Map()), text);
      assert.equal(runHook(PAYLOADS.codexPrompt(text, cwd), {}, home, 'codex').output, undefined);
    }
    assert.equal(codex({ password: ref, api_key: ref }), undefined);
  }
});

it('values that only resemble code references are still redacted', () => {
  const r = createRedactor([]);
  for (const v of ['Summer.2026.password', 'correct.horse2.battery', 'config.Zx81kQ0pLmN4.password', 'config.db1.hunter22x', 'aB3/xY9kQ2/mN4pL.ts', 'src/Zx81kQ0pLmN/keys.ts', 'src/auth1/keys', FAKE.custom]) {
    assert.ok(!r.string(`password=${v}`, new Map()).includes(v), v);
  }
  // A value known from the environment is redacted whatever it looks like.
  assert.ok(!createRedactor([{ name: 'X_SECRET', value: references[0]! }]).string(`password: ${references[0]}`, new Map()).includes(references[0]!));
});

it('finds every form among thousands of known values, and stays fast', () => {
  const many = Array.from({ length: 5000 }, (_, i) => ({ name: 'S' + i, value: 'v' + (i * 7919).toString(36).padStart(5, '0') + 'Qz-9' + i }));
  const r = createRedactor(many);
  for (const form of knownForms([many[0]!, many[2500]!, many[4999]!])) {
    assert.ok(!r.string('x ' + form.value + ' y', new Map()).includes(form.value));
  }
  const log = 'GET /api/v1/items status=200 ms=12\n'.repeat(30_000);
  const start = performance.now();
  assert.equal(r.string(log, new Map()), log);
  assert.ok(performance.now() - start < 3000);
});

it('Copilot errors about an invalid hooks file do not quote it', () => {
  const dir = join(home, 'copilot', '.github', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'hushout.json'), FAKE.custom);
  for (const command of ['install', 'uninstall']) {
    const result = spawnSync(process.execPath, [cli, command, '--agent', 'copilot', '--project'], {
      cwd: join(home, 'copilot'), env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.ok(!(result.stdout + result.stderr).includes(FAKE.custom));
    assert.match(result.stderr, /not valid JSON/);
  }
});

it('Codex can withhold excessively deep output without traversing it twice', () => {
  let data: unknown = FAKE.github;
  for (let i = 0; i < 12000; i++) data = [data];
  const result = codex(data);
  assert.equal(result?.decision, 'block');
  assert.match(result.reason, /withheld/);
});

it('removed markers cannot cancel additions in another file, hunk or credential', () => {
  const a = '[REDACTED:env:A]';
  for (const boundary of ['*** Update File: b', '*** Add File: b', '@@', '@@ function']) {
    assert.equal(patchMarkers('-x=' + a + '\n' + boundary + '\n+y=' + a), 1);
  }
  assert.equal(patchMarkers('-x=' + a + '\n+y=[REDACTED:env:B]'), 1);
  assert.equal(patchMarkers('-x=' + a + '\n+y=' + a), 0);
});

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const call = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, '--agent', 'codex'], {
  cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, 'cx'), HUSHOUT_PROMPT_SCAN: 'block' }, encoding: 'utf8',
});

it('doctor detects changed Codex matcher, hook type and timeout without printing their values', () => {
  assert.equal(call('install', '--user').status, 0);
  const path = join(home, 'cx', 'hooks.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.hooks.PreToolUse[0].matcher = FAKE.github;
  config.hooks.PostToolUse[0].hooks[0].type = 'other';
  config.hooks.UserPromptSubmit[0].hooks[0].timeout = 1;
  writeFileSync(path, JSON.stringify(config));
  const result = call('doctor');
  assert.equal(result.status, 1);
  for (const name of Object.keys(config.hooks)) assert.ok(result.stdout.includes(name));
  assert.ok(!(result.stdout + result.stderr).includes(FAKE.github));
  assert.equal(call('install', '--user').status, 0);
  const repaired = call('doctor');
  assert.equal(repaired.status, 0);
  assert.match(repaired.stdout, /denied a synthetic marker write/);
  assert.match(repaired.stdout, /blocked a synthetic Codex prompt/);
});

it('invalid JSON diagnostics never echo nearby settings content', () => {
  const dir = join(cwd, '.codex');
  mkdirSync(dir);
  const path = join(dir, 'hooks.json');
  const original = 'privateSnippet';
  writeFileSync(path, original);
  const result = call('install', '--project');
  assert.equal(result.status, 1);
  assert.ok(!(result.stderr + result.stdout).includes(original));
  assert.equal(readFileSync(path, 'utf8'), original);
});

const value = 'opaque-A9z+lab/42! ☃';
const known = [{ name: 'LAB_SECRET', value }];
const forms = {
  hex: Buffer.from(value).toString('hex'),
  upper: Buffer.from(value).toString('hex').toUpperCase(),
  form: new URLSearchParams({ v: value }).toString().slice(2),
  lower: encodeURIComponent(value).replace(/%../g, c => c.toLowerCase()),
  lf: Buffer.from(value + '\n').toString('base64'),
  crlf: Buffer.from(value + '\r\n').toString('base64'),
};
for (const [kind, form] of Object.entries(forms)) {
  it('redacts known ' + kind + ' at every stream split and in Codex prompts', () => {
    const r = createRedactor(known);
    for (let i = 0; i <= form.length; i++) {
      const s = new StreamRedactor(r, known);
      const out = s.push('before ' + form.slice(0, i)) + s.idle() + s.push(form.slice(i) + ' after\n') + s.end();
      assert.equal(out, 'before [REDACTED:env:LAB_SECRET] after\n');
    }
    const result = runHook(PAYLOADS.codexPrompt(form, cwd), { LAB_SECRET: value }, home, 'codex');
    assert.equal((result.output as { decision?: string })?.decision, 'block');
  });
}

it('an unpaired surrogate cannot disable scanning of unrelated tokens', () => {
  const env = { LAB_SECRET: 'malformed-\ud800-value' };
  const result = runHook(PAYLOADS.codexPrompt(FAKE.github, cwd), env, home, 'codex');
  assert.equal((result.output as { decision?: string })?.decision, 'block');
  const r = createRedactor([{ name: 'LAB_SECRET', value: env.LAB_SECRET }]);
  assert.equal(r.string(env.LAB_SECRET, new Map()), '[REDACTED:env:LAB_SECRET]');
});

it('doctor never claims prompt blocking in warn or off mode', () => {
  for (const mode of ['warn', 'off']) {
    const result = spawnSync(process.execPath, [cli, 'doctor', '--agent', 'codex'], {
      cwd: home, encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home,
        CODEX_HOME: join(home, 'cx'), HUSHOUT_PROMPT_SCAN: mode, HUSHOUT_FAIL_OPEN: '1' },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Prompts are not blocked/);
    assert.match(result.stdout, /HUSHOUT_FAIL_OPEN=1/);
    assert.doesNotMatch(result.stdout, /prompt is blocked/);
  }
});

it('the fast path treats regex punctuation, backslashes and split surrogate pairs as literals', () => {
  const secrets = ['.*(x)[a]', 'a|b^c$+?', 'abc1234\\', 'abc1234\u{1f680}', '{5}test!'].map((prefix, i) =>
    ({ name: 'LAB_SECRET_' + i, value: prefix + 'Qz12345' }));
  const r = createRedactor(secrets);
  for (const form of knownForms(secrets)) {
    assert.equal(r.string(form.value, new Map()), '[REDACTED:env:' + form.name + ']');
  }
  assert.equal(r.string('ordinary output', new Map()), 'ordinary output');
});

it('Codex scans image-labelled text and keeps __proto__ as ordinary data', () => {
  const result = codex({ type: 'image', data: FAKE.github, ['__proto__']: 'keep' });
  assert.equal(result?.decision, 'block');
  assert.ok(!result.reason.includes(FAKE.github));
  assert.ok(result.reason.includes('"__proto__":"keep"'));
});
