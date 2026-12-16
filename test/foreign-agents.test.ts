import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { identifyAgent } from '../src/agents/identify.js';
import { PAYLOADS } from './agent-payloads.js';
import { FAKE } from './fixtures.js';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');
const cwd = mkdtempSync(join(tmpdir(), 'hushout-foreign-'));

function hook(payload: unknown) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const p = spawnSync(process.execPath, [CLI, 'hook'], { input, encoding: 'utf8', env: { ...process.env, HOME: cwd, USERPROFILE: cwd } });
  assert.ok(!(p.stdout + p.stderr).includes(FAKE.github), 'the hook must never print a secret value');
  return p;
}

describe('identifyAgent', () => {
  const s = 'x';
  const cases: [string, unknown, string][] = [
    ['Claude Code', PAYLOADS.claude(s, cwd), 'claude'],
    ['Copilot via .claude/settings.json', PAYLOADS.copilotCompat(s, cwd), 'copilot'],
    ['Copilot via .claude/settings.json, prompt', PAYLOADS.copilotCompatPrompt(s, cwd), 'copilot'],
    ['Copilot hook file', PAYLOADS.copilotNative(s, cwd), 'copilot'],
    ['Copilot hook file, prompt', PAYLOADS.copilotNativePrompt(s, cwd), 'copilot'],
    ['Codex', PAYLOADS.codex(s, cwd), 'codex'],
    ['Codex prompt', PAYLOADS.codexPrompt(s, cwd), 'codex'],
    ['Codex without a saved transcript', { ...PAYLOADS.codex(s, cwd), transcript_path: null }, 'codex'],
    ['OpenCode', PAYLOADS.opencode(s, cwd), 'unknown'],
    ['empty object', {}, 'unknown'],
    ['null', null, 'unknown'],
    ['array', [], 'unknown'],
    // Anything that could be Claude Code must stay Claude Code, or redaction would be lost there.
    ['Claude Code that gains a turn_id', { ...PAYLOADS.claude(s, cwd), turn_id: 't1' }, 'claude'],
    ['Claude Code that also gains a tool_result', { ...PAYLOADS.claude(s, cwd), tool_result: { text_result_for_llm: s } }, 'claude'],
    ['Claude Code tool that returned nothing', { ...PAYLOADS.claude(s, cwd), tool_response: undefined }, 'claude'],
    ['minimal Claude Code event', { hook_event_name: 'PostToolUse', tool_response: s }, 'claude'],
  ];
  for (const [name, payload, want] of cases) {
    it(`${name}: ${want}`, () => assert.equal(identifyAgent(payload === null ? null : JSON.parse(JSON.stringify(payload))), want));
  }
});

describe('hook with another agent’s payload', () => {
  it('still redacts for Claude Code, silently and with status 0', () => {
    const p = hook(PAYLOADS.claude(FAKE.github, cwd));
    assert.equal(p.status, 0);
    assert.equal(p.stderr, '');
    assert.match(JSON.parse(p.stdout).hookSpecificOutput.updatedToolOutput.stdout, /\[REDACTED:github-token\]/);
  });

  it('replaces secrets used only as nested object keys in tool output', () => {
    const result = { content: [{ allowed: { [FAKE.github]: true } }] };
    const cases = [
      { ...PAYLOADS.claude('', cwd), tool_response: result },
      { ...PAYLOADS.codex('', cwd), tool_response: result },
      { ...PAYLOADS.copilotNative('', cwd), toolResult: { textResultForLlm: result } },
      { ...PAYLOADS.copilotCompat('', cwd), tool_result: { text_result_for_llm: result } },
    ];
    for (const payload of cases) {
      const p = hook(payload);
      assert.equal(p.status, 0);
      const answer = JSON.parse(p.stdout);
      const replacement = answer.hookSpecificOutput?.updatedToolOutput ?? answer.reason ?? answer.modifiedResult.textResultForLlm;
      assert.ok(JSON.stringify(replacement).includes('[REDACTED:github-token]'));
    }
  });

  it('prints nothing for a Claude Code tool that returned nothing', () => {
    const p = hook({ ...PAYLOADS.claude('x', cwd), tool_response: undefined });
    assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', '']);
  });

  for (const key of ['opencode'] as const) {
    it(`${key}: a secret it can't redact gives status 2 and a warning naming the rule`, () => {
      const p = hook(PAYLOADS[key](FAKE.github, cwd));
      assert.equal(p.status, 2);
      assert.equal(p.stdout, '', 'no Claude Code answer: Codex would ignore it, and it must not look redacted');
      assert.match(p.stderr, /could NOT redact/);
      assert.match(p.stderr, /github-token/);
    });

    it(`${key}: ordinary output gives status 1, which no agent treats as blocking`, () => {
      const p = hook(PAYLOADS[key]('none', cwd));
      assert.equal(p.status, 1);
      assert.match(p.stderr, /Do not rely on hushout in this agent/);
    });
  }

  for (const key of ['copilotCompatPrompt', 'codexPrompt'] as const) {
    it(`${key}: prompts are still blocked (both agents honour the same answer)`, () => {
      const p = hook(PAYLOADS[key](FAKE.github, cwd));
      assert.equal(p.status, 0);
      assert.equal(JSON.parse(p.stdout).decision, 'block');
    });
  }

  it('does not count a secret that is only in the command as exposed output', () => {
    const p = hook({ ...PAYLOADS.opencode('none', cwd), tool_input: { command: `echo ${FAKE.github} | wc -c` } });
    assert.equal(p.status, 1);
    assert.doesNotMatch(p.stderr, /github-token/);
  });

  for (const [name, raw] of [
    ['empty input', ''],
    ['cut-off JSON', `{"hook_event_name":"PostToolUse","tool_response":"${FAKE.github}`],
    ['null', 'null'],
    ['an array', `["${FAKE.github}"]`],
    ['a string', `"${FAKE.github}"`],
  ] as const) {
    it(`malformed input (${name}): status 1 and a warning that doesn't echo it`, () => {
      const p = hook(raw);
      assert.equal(p.status, 1);
      assert.equal(p.stdout, '');
      assert.match(p.stderr, /not a valid JSON object/);
    });
  }
});
