import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHook } from '../src/hook.js';
import { PAYLOADS } from './agent-payloads.js';

const home = mkdtempSync(join(tmpdir(), 'hushout-codex-'));
const cwd = join(home, 'project');
const cx = join(home, 'codex home');
mkdirSync(cwd);
mkdirSync(cx);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const fake = 'Mirror98opaqueLab123';
const value = 'Lab7boundaries9fake';
const marker = '[REDACTED:credential-field]';
const call = (args: string[], input = '') => spawnSync(process.execPath, [cli, ...args], {
  cwd, input, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: cx, LAB_SECRET: value },
});
const reply = {
  content: [{ type: 'text', text: 'before ' + fake + ' after' }],
  structuredContent: { access_token: fake, cursor: 'page9LabToken456', [fake]: 'label' },
};

it('Codex hook removes mirrored values even before their credential field, including map keys', () => {
  const result = runHook({ ...PAYLOADS.codex('', cwd), tool_name: 'mcp__lab__read', tool_response: reply }, {}, home, 'codex').output;
  const text = JSON.stringify(result);
  assert.ok(text.includes(marker) && text.includes('page9LabToken456'));
  assert.ok(!text.includes(fake));
});

it('source-side MCP filter covers text and structured copies, retaining isError and context', () => {
  for (const isError of [true, false]) {
    const r = call(['redact', '--mcp-result'], JSON.stringify({ ...reply, isError }));
    assert.equal(r.status, 0);
    assert.ok(!(r.stdout + r.stderr).includes(fake));
    const out = JSON.parse(r.stdout);
    assert.equal(out.isError, isError);
    assert.equal(out.content[0].text, 'before ' + marker + ' after');
    assert.equal(out.structuredContent.access_token, marker);
    assert.equal(out.structuredContent.cursor, 'page9LabToken456');
  }
});

it('source-side MCP filter emits no result or private parser excerpts on invalid or unsupported input', () => {
  for (const raw of [fake, '{}', JSON.stringify({jsonrpc:'2.0',id:2,result:reply}), JSON.stringify({content:[{type:'image',data:fake}]})]) {
    const r = call(['redact', '--mcp-result'], raw);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.ok(!r.stderr.includes(fake));
  }
});

it('Codex scan distinguishes missing or empty homes from a checked clean record', () => {
  const scan = () => call(['scan', '--agent', 'codex']);
  assert.equal(scan().status, 2);
  writeFileSync(join(cx, 'history.jsonl'), '{"text":"ordinary sample"}\n');
  writeFileSync(join(cx, 'auth.json'), value);
  assert.equal(scan().status, 0);
});

it('Codex scan checks archives, nested rollouts and SQLite WAL bytes without printing paths or changing files', () => {
  const dir = join(cx, 'sessions', '2026', '12', '17');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(cx, 'archived_sessions'));
  const file = join(dir, 'rollout-' + fake + '.jsonl');
  const data = JSON.stringify({ text: value });
  writeFileSync(file, data);
  writeFileSync(join(cx, 'archived_sessions', 'rollout-old.jsonl'), Buffer.from(value).toString('hex'));
  writeFileSync(join(cx, 'thread_history_1.sqlite-wal'), Buffer.concat([Buffer.alloc(256 * 1024 - 5), Buffer.from(value)]));
  const r = call(['scan', '--agent', 'codex']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /sessions: 1\/1/);
  assert.match(r.stdout, /archived_sessions: 1\/1/);
  assert.match(r.stdout, /SQLite: 1\/1/);
  assert.ok(![fake, value].some(v => (r.stdout + r.stderr).includes(v)));
  assert.equal(readFileSync(file, 'utf8'), data);
  assert.equal(call(['scan', '--agent', 'codex', cwd]).status, 2);
});

it('a possible exposure is reported as such even when the scan is incomplete', () => {
  symlinkSync(home, join(cx, 'sessions', 'linked'), 'junction'); // not followed, so the scan is incomplete
  const r = call(['scan', '--agent', 'codex']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /incomplete/);
});

it('doctor rejects asynchronous Codex hooks that cannot block a result', () => {
  assert.equal(call(['install', '--agent', 'codex']).status, 0);
  const file = join(cx, 'hooks.json');
  const hooks = JSON.parse(readFileSync(file, 'utf8'));
  hooks.hooks.PostToolUse[0].hooks[0].async = true;
  writeFileSync(file, JSON.stringify(hooks));
  const r = call(['doctor', '--agent', 'codex']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /unexpected registration for PostToolUse/);
});

it('a shorter known substring cannot expose the remainder of a structured credential field', () => {
  const r = call(['redact', '--mcp-result'], JSON.stringify({ content: [], structuredContent: { password: value + fake } }));
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).structuredContent.password, marker);
});

// Review of Mission 002: the copy in text lost only the known part, and the rest was sent.
it('a copy of a credential field in text is replaced whole, even when part of it is a known value', () => {
  const tool_response = { content: [{ type: 'text', text: 'copy ' + value + fake + ' end' }], structuredContent: { password: value + fake } };
  const r = call(['redact', '--mcp-result'], JSON.stringify(tool_response));
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(fake), 'filter');
  assert.equal(JSON.parse(r.stdout).content[0].text, 'copy ' + marker + ' end');
  const hook = runHook({ ...PAYLOADS.codex('', cwd), tool_name: 'mcp__lab__read', tool_response }, { LAB_SECRET: value }, home, 'codex').output;
  assert.ok(!JSON.stringify(hook).includes(fake), 'hook');
});

it('Codex withholds excessive credential collections instead of returning an unscanned tail', () => {
  const data = Array.from({length: 129}, (_, i) => ({ password: fake + i }));
  const r = runHook({ ...PAYLOADS.codex('', cwd), tool_response: data }, {}, home, 'codex');
  assert.match(JSON.stringify(r.output), /withheld/);
  assert.ok(!JSON.stringify(r.output).includes(fake));
});

it('Codex shell preflight never grants, rewrites or substitutes a command', () => {
  for (const tool_name of ['Bash', 'write_stdin', 'mcp__lab__read']) {
    const payload = { ...PAYLOADS.codex('', cwd), hook_event_name: 'PreToolUse', tool_name, tool_input: { command: 'Get-Content .env' } };
    assert.equal(runHook(payload, {}, home, 'codex').output, undefined);
  }
});
