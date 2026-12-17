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

it('Codex withholds results with credential keys, even when two keys would redact to the same name', () => {
  const result = codex({ [FAKE.github]: 'one', [FAKE.github + 'A']: 'two' });
  assert.equal(result?.decision, 'block');
  assert.ok(!JSON.stringify(result).includes(FAKE.github));
  assert.match(result.reason, /withheld/);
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
