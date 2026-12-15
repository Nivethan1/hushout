import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runHook, runHookText } from '../src/hook.js';
import { PAYLOADS } from './agent-payloads.js';
import { FAKE } from './fixtures.js';

const cwd = mkdtempSync(join(tmpdir(), 'hushout-copilot-'));
writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
const run = (payload: object, env: NodeJS.ProcessEnv = {}) => runHook(payload, env, cwd);
const out = (payload: object, env?: NodeJS.ProcessEnv) => {
  const o = run(payload, env).output as any;
  assert.ok(!JSON.stringify(o ?? '').includes(FAKE.custom));
  return o;
};
const { toolResult: _r, ...nativeBase } = PAYLOADS.copilotNative('', cwd);
const { tool_result: _t, ...compatBase } = PAYLOADS.copilotCompat('', cwd);

describe('Copilot adapter', () => {
  for (const key of ['copilotCompat', 'copilotNative'] as const) {
    it(`${key}: replaces output through modifiedResult and keeps every other line`, () => {
      const o = out(PAYLOADS[key](FAKE.custom, cwd));
      assert.equal(o.modifiedResult.resultType, 'success');
      assert.match(o.modifiedResult.textResultForLlm, /deploy started\n.*\[REDACTED:env:WEBHOOK_SECRET\]\n.*finished OK/);
    });
    it(`${key}: leaves ordinary output alone`, () => assert.equal(out(PAYLOADS[key]('none', cwd)), undefined));
  }

  it('keeps the result type of a failed call', () => {
    const p = { ...nativeBase, toolResult: { resultType: 'failure', textResultForLlm: FAKE.custom } };
    assert.equal(out(p).modifiedResult.resultType, 'failure');
  });

  for (const key of ['copilotCompatPrompt', 'copilotNativePrompt'] as const) {
    it(`${key}: blocks a prompt with a secret or a secret file`, () => {
      assert.equal(out(PAYLOADS[key](FAKE.custom, cwd)).decision, 'block');
      assert.equal(out({ ...PAYLOADS[key]('', cwd), prompt: 'check @.env' }).decision, 'block');
      assert.equal(out({ ...PAYLOADS[key]('', cwd), prompt: 'check .env' }), undefined);
    });
  }

  it('HUSHOUT_PROMPT_SCAN=warn: no answer exists for that, so the warning goes to stderr', () => {
    const r = run(PAYLOADS.copilotNativePrompt(FAKE.custom, cwd), { HUSHOUT_PROMPT_SCAN: 'warn' });
    assert.equal(r.output, undefined);
    assert.equal(r.exitCode, 1);
    assert.match(r.warning!, /WEBHOOK_SECRET/);
  });

  it('a failed tool whose error holds a secret: warns the model in each format', () => {
    assert.match(out({ ...nativeBase, error: `bad ${FAKE.custom}` }).additionalContext, /could NOT be redacted/);
    const compat = out({ ...compatBase, hook_event_name: 'PostToolUseFailure', error: `bad ${FAKE.custom}` });
    assert.match(compat.additionalContext, /could NOT be redacted/);
    assert.equal(out({ ...nativeBase, error: 'no such file' }), undefined);
  });

  it('denies writing markers into a file, in each format', () => {
    const m = '[REDACTED:env:A]';
    const native = (toolName: string, toolArgs: unknown) => out({ ...nativeBase, toolName, toolArgs });
    assert.equal(native('create', { path: 'x', file_text: m }).permissionDecision, 'deny');
    assert.equal(native('edit', { path: 'x', old_str: 'a', new_str: m }).permissionDecision, 'deny');
    assert.equal(native('edit', JSON.stringify({ path: 'x', old_str: 'a', new_str: m })).permissionDecision, 'deny');
    assert.equal(native('apply_patch', `+A=${m}`).permissionDecision, 'deny');
    assert.equal(native('edit', { path: 'x', old_str: m, new_str: m }), undefined);
    assert.equal(native('powershell', { command: 'ls' }), undefined, 'never answers for other tools');
    const compat = { ...compatBase, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { path: 'x', file_text: m } };
    assert.equal(out(compat).hookSpecificOutput.permissionDecision, 'deny');
  });

  it('--event postToolUse: a renamed output field is never silent', () => {
    const raw = JSON.stringify({ ...nativeBase, newResult: { text: FAKE.custom } });
    const r = runHookText(raw, {}, cwd, 'copilot', 'postToolUse');
    assert.equal(r.exitCode, 2);
    assert.ok(!r.warning!.includes(FAKE.custom));
    const ok = runHookText(JSON.stringify(PAYLOADS.copilotNative(FAKE.custom, cwd)), {}, cwd, 'copilot', 'postToolUse');
    assert.ok((ok.output as any).modifiedResult);
    assert.deepEqual(runHookText(raw, {}, cwd, 'copilot', 'preToolUse').exitCode, undefined);
  });

  it('an unknown result format with a secret: status 2, so Copilot shows the warning', () => {
    const r = run({ ...nativeBase, toolResult: { newField: FAKE.custom } });
    assert.equal(r.exitCode, 2);
    assert.match(r.warning!, /could NOT redact/);
  });
});
