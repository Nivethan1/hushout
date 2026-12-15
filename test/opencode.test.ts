import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPlugin } from '../src/agents/opencode.js';
import { agentInfo } from '../src/agents/registry.js';
import { installAgent } from '../src/agents/setup.js';
import { FAKE } from './fixtures.js';

const cwd = mkdtempSync(join(tmpdir(), 'hushout-opencode-'));
writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);

type Hook = (e: Record<string, unknown>) => Promise<void>;
/** Registers a plugin's hooks the way OpenCode 2.5.1 does, and returns a function that fires one. */
async function load(plugin: { setup: (ctx: any) => Promise<void> }, directory: unknown = cwd) {
  const hooks: Record<string, Hook> = {};
  const hook = (name: string, fn: Hook) => void (hooks[name] = fn);
  await plugin.setup({ location: { directory }, tool: { hook }, session: { hook } });
  return async (name: string, event: Record<string, unknown>) => {
    await hooks[name]!(event);
    return event as any;
  };
}
const fresh = (env: NodeJS.ProcessEnv = {}) => load(createPlugin(env));

describe('OpenCode plugin', () => {
  it('redacts every part of a tool result and keeps its shape', async () => {
    const result = { output: { exit: 3, text: FAKE.custom }, content: [{ type: 'text', text: `a\n${FAKE.custom}\nb` }], metadata: { n: 1 } };
    const e = await (await fresh())('execute.after', { tool: 'shell', status: 'completed', result });
    const m = '[REDACTED:env:WEBHOOK_SECRET]';
    assert.deepEqual(e.result, { output: { exit: 3, text: m }, content: [{ type: 'text', text: `a\n${m}\nb` }], metadata: { n: 1 } });
  });

  it('redacts the error text of a failed tool', async () => {
    const e = await (await fresh())('execute.after', { tool: 'read', status: 'error', error: { type: 'x', message: `no ${FAKE.custom}` } });
    assert.deepEqual(e.error, { type: 'x', message: 'no [REDACTED:env:WEBHOOK_SECRET]' });
  });

  it('redacts errors in other shapes, and leaves clean values untouched', async () => {
    const fire = await fresh();
    const m = '[REDACTED:env:WEBHOOK_SECRET]';
    assert.equal((await fire('execute.after', { error: FAKE.custom })).error, m);
    assert.equal((await fire('execute.after', { error: new Error(FAKE.custom) })).error.message, m);
    assert.deepEqual((await fire('execute.after', { error: { message: 'x', details: FAKE.custom } })).error, { message: 'x', details: m });
    const result = { bytes: new Uint8Array([1, 2]) };
    const error = new Error('fine');
    const e = await fire('execute.after', { result, error });
    assert.ok(e.result === result && e.error === error);
  });

  it('redacts a prompt; HUSHOUT_PROMPT_SCAN=off leaves it alone', async () => {
    const prompt = () => ({ prompt: { text: `use ${FAKE.custom}`, files: [] } });
    assert.equal((await (await fresh())('prompt', prompt())).prompt.text, 'use [REDACTED:env:WEBHOOK_SECRET]');
    assert.equal((await (await fresh({ HUSHOUT_PROMPT_SCAN: 'off' }))('prompt', prompt())).prompt.text, `use ${FAKE.custom}`);
  });

  it('refuses a prompt that attaches a secret file', async () => {
    const fire = await fresh();
    await assert.rejects(fire('prompt', { prompt: { text: 'x', files: [{ uri: 'file:///p/.env' }] } }), /attaches a secret file/);
    for (const uri of ['file:///p/.env?start=1&end=9', 'file:///p/%2Eenv']) {
      await assert.rejects(fire('prompt', { prompt: { text: 'x', files: [{ uri }] } }), /attaches a secret file/);
    }
    await fire('prompt', { prompt: { text: 'x', files: [{ uri: 'file:///p/readme.md' }] } });
  });

  it('redacts background output and tool results in each model request, but not reasoning or tool calls', async () => {
    const m = '[REDACTED:env:WEBHOOK_SECRET]';
    const messages = (v: string) => [
      { role: 'user', content: [{ type: 'text', text: `typed ${v}` }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: FAKE.custom }, { type: 'tool-call', input: { command: FAKE.custom } }] },
      { role: 'tool', content: [{ type: 'tool-result', result: { type: 'text', value: v } }] },
      { role: 'user', content: [{ type: 'text', text: `<background-result>${v}</background-result>` }], metadata: { source: 'shell' } },
    ];
    for (const request of ['context', 'compaction', 'generate', 'title']) {
      assert.deepEqual((await (await fresh())(request, { messages: messages(FAKE.custom) })).messages, messages(m));
    }
    const off = (await (await fresh({ HUSHOUT_PROMPT_SCAN: 'off' }))('context', { messages: messages(FAKE.custom) })).messages;
    assert.equal(off[0].content[0].text, `typed ${FAKE.custom}`);
    assert.deepEqual(off.slice(1), messages(m).slice(1));
  });

  it('refuses to write markers into a file', async () => {
    const fire = await fresh();
    const m = '[REDACTED:env:A]';
    await assert.rejects(fire('execute.before', { tool: 'write', input: { path: 'x', content: m } }), /destroy the real values/);
    await assert.rejects(fire('execute.before', { tool: 'edit', input: { oldString: 'a', newString: m } }), /destroy the real values/);
    await fire('execute.before', { tool: 'edit', input: { oldString: m, newString: m } });
    await fire('execute.before', { tool: 'shell', input: { command: 'ls' } });
  });

  it('throws when redaction fails (OpenCode then withholds the output), unless HUSHOUT_FAIL_OPEN=1', async () => {
    const deep: any = {};
    deep.self = deep; // endless recursion in redactDeep
    await assert.rejects((await fresh())('execute.after', { result: deep }), /redaction failed/);
    assert.equal((await (await fresh({ HUSHOUT_FAIL_OPEN: '1' }))('execute.after', { result: deep })).result, deep);
  });
});

describe('installed OpenCode plugin file', () => {
  const install = (cli: string) => {
    const file = join(mkdtempSync(join(tmpdir(), 'hushout-stub-')), 'hushout.mjs');
    installAgent(agentInfo('opencode')!, file, cli);
    return file;
  };
  const cli = join(import.meta.dirname, '..', 'src', 'cli.js');

  it('loads hushout from where it is installed', async () => {
    const plugin = (await import(pathToFileURL(install(cli)).href)).default;
    const e = await (await load(plugin))('execute.after', { result: { content: FAKE.github } });
    assert.equal(e.result.content, '[REDACTED:github-token]');
  });

  it('withholds output with an explanation when hushout is gone', async () => {
    const plugin = (await import(pathToFileURL(install('/gone/dist/src/cli.js')).href)).default;
    await assert.rejects((await load(plugin))('execute.after', { result: 'x' }), /could not be loaded/);
  });

  it('holds no secret value', () => assert.ok(!readFileSync(install(cli), 'utf8').includes('REDACTED')));
});
