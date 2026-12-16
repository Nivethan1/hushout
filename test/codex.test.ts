import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { patchMarkers } from '../src/agents/codex.js';
import { runHook } from '../src/hook.js';
import { PAYLOADS } from './agent-payloads.js';
import { FAKE } from './fixtures.js';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');
const cwd = mkdtempSync(join(tmpdir(), 'hushout-codex-'));
writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
const run = (payload: object, env: NodeJS.ProcessEnv = {}) => runHook(payload, env, cwd, 'codex');
const out = (payload: object, env?: NodeJS.ProcessEnv) => run(payload, env).output as any;

describe('Codex adapter', () => {
  it('replaces output through decision:block and keeps every other line', () => {
    const o = out(PAYLOADS.codex(FAKE.custom, cwd));
    assert.equal(o.decision, 'block');
    assert.match(o.reason, /GITHUB_TOKEN=\[REDACTED:env:WEBHOOK_SECRET\]/);
    assert.match(o.reason, /10:01 deploy started[\s\S]*10:02 deploy finished OK/);
    assert.match(o.reason, /the tool call ran/);
    assert.ok(!JSON.stringify(o).includes(FAKE.custom));
  });

  it('never sends updatedToolOutput: Codex ignores the whole answer when it is present', () => {
    assert.ok(!JSON.stringify(out(PAYLOADS.codex(FAKE.github, cwd))).includes('updatedToolOutput'));
  });

  it('leaves ordinary output alone', () => assert.equal(out(PAYLOADS.codex('nothing here', cwd)), undefined));

  it('redacts structured (MCP) results too', () => {
    const o = out({ ...PAYLOADS.codex('', cwd), tool_name: 'mcp__x__y', tool_response: { content: [{ type: 'text', text: FAKE.github }] } });
    assert.match(o.reason, /\[REDACTED:github-token\]/);
    assert.ok(!o.reason.includes(FAKE.github));
  });

  it('blocks a prompt with a secret, without repeating it', () => {
    const o = out(PAYLOADS.codexPrompt(FAKE.github, cwd));
    assert.equal(o.decision, 'block');
    assert.match(o.reason, /github-token/);
    assert.ok(!o.reason.includes(FAKE.github));
  });

  it('HUSHOUT_PROMPT_SCAN=warn adds a note, =off does nothing', () => {
    const p = PAYLOADS.codexPrompt(FAKE.github, cwd);
    const o = out(p, { HUSHOUT_PROMPT_SCAN: 'warn' });
    assert.equal(o.decision, undefined);
    assert.match(o.hookSpecificOutput.additionalContext, /hushout WARNING/);
    assert.equal(out(p, { HUSHOUT_PROMPT_SCAN: 'off' }), undefined);
  });

  it('denies an apply_patch that would write markers over real values', () => {
    const patch = '*** Begin Patch\n*** Update File: .env\n@@\n-A=1\n+A=[REDACTED:env:A]\n*** End Patch';
    const event = { ...PAYLOADS.codex('', cwd), hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch } };
    assert.equal(out(event).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(out({ ...event, tool_input: { command: patch.replace('+A=[REDACTED:env:A]', '+A=2') } }), undefined);
    assert.equal(out({ ...event, tool_name: 'Bash', tool_input: { command: 'ls' } }), undefined, 'never answers for other tools');
  });

  it('counts only markers a patch adds', () => {
    assert.equal(patchMarkers('-x [REDACTED:a]\n+y [REDACTED:a]'), 0);
    assert.equal(patchMarkers(' ctx [REDACTED:a]\n+y [REDACTED:a]\n+[REDACTED:b]'), 2);
  });

  it('a PostToolUse without output: warns, and status 2 makes Codex withhold it if it holds a secret', () => {
    const { tool_response: _, ...rest } = PAYLOADS.codex('', cwd);
    assert.equal(run({ ...rest, new_output_field: FAKE.github }).exitCode, 2);
    assert.equal(run(rest).exitCode, 1);
  });

  it('--agent codex notices a payload that no longer looks like Codex', () => {
    const { turn_id: _, ...changed } = PAYLOADS.codex(FAKE.github, cwd);
    const r = run(changed);
    assert.equal(r.output, undefined);
    assert.equal(r.exitCode, 2);
    assert.match(r.warning!, /not OpenAI Codex/);
  });

  it('works without --agent as well, because the payload is recognised', () => {
    assert.equal((runHook(PAYLOADS.codex(FAKE.github, cwd), {}, cwd).output as any).decision, 'block');
  });
});

describe('hook --agent (command line)', () => {
  const cli = (args: string[], payload: object) =>
    spawnSync(process.execPath, [CLI, 'hook', ...args], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
    });

  it('codex: redacts end to end', () => {
    const p = cli(['--agent', 'codex'], PAYLOADS.codex(FAKE.github, cwd));
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(p.stdout).decision, 'block');
  });
  it('claude: never treats the payload as another agent’s', () => {
    const p = cli(['--agent', 'claude'], PAYLOADS.codex(FAKE.github, cwd));
    assert.match(JSON.parse(p.stdout).hookSpecificOutput.updatedToolOutput, /REDACTED/);
  });
  it('claude: same answer as no option', () => {
    const payload = PAYLOADS.claude(FAKE.github, cwd);
    assert.equal(cli(['--agent', 'claude'], payload).stdout, cli([], payload).stdout);
  });
  for (const args of [['--agent', 'nope'], ['--agent']]) {
    it(`"${args.join(' ')}" is an error, not a fallback`, () => {
      const p = cli(args, PAYLOADS.codex(FAKE.github, cwd));
      assert.equal(p.status, 1);
      assert.equal(p.stdout, '');
      assert.match(p.stderr, /must be one of/);
    });
  }
});
