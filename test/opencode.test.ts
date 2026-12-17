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

  it('still stops model requests when hushout is gone and OpenCode refuses the tool hook', async () => {
    const plugin = (await import(pathToFileURL(install('/gone/dist/src/cli.js')).href)).default;
    const hooks: Record<string, Hook> = {};
    const refuse = () => {
      throw new TypeError('not a function');
    };
    await plugin.setup({ tool: { hook: refuse }, session: { hook: (n: string, f: Hook) => (n === 'title' ? refuse() : void (hooks[n] = f)) } });
    for (const n of ['prompt', 'context', 'http.request']) await assert.rejects(hooks[n]!({}), /could not be loaded/);
  });

  it('withholds output with an explanation when hushout is gone', async () => {
    const plugin = (await import(pathToFileURL(install('/gone/dist/src/cli.js')).href)).default;
    await assert.rejects((await load(plugin))('execute.after', { result: 'x' }), /could not be loaded/);
  });

  it('holds no secret value', () => assert.ok(!readFileSync(install(cli), 'utf8').includes('REDACTED')));
});

describe('OpenCode plugin: what the model provider finally receives', () => {
  const m = '[REDACTED:env:WEBHOOK_SECRET]';
  const post = (body: unknown) =>
    new Request('http://127.0.0.1/v1', { method: 'POST', headers: { 'x-key': 'k', 'content-length': '1' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  it('redacts system text (AGENTS.md and other instruction files)', async () => {
    const e = await (await fresh())('context', { system: [{ type: 'text', text: `token ${FAKE.custom}` }], messages: [] });
    assert.equal(e.system[0].text, `token ${m}`);
  });

  it('redacts anything left in the final request, and keeps its headers', async () => {
    const e = await (await fresh())('http.request', { request: post({ system: FAKE.custom, messages: [{ role: 'x', new_field: [`a ${FAKE.custom}`] }], n: 1 }) });
    assert.deepEqual(await e.request.json(), { system: m, messages: [{ role: 'x', new_field: [`a ${m}`] }], n: 1 });
    assert.equal(e.request.headers.get('x-key'), 'k');
    assert.equal(e.request.method, 'POST');
    assert.equal(e.request.headers.get('content-length'), null);
  });

  it('redacts tool result keys in both execute.after and the final request', async () => {
    const fire = await fresh();
    const result = { allowed: { [FAKE.custom]: true } };
    const clean = { allowed: { [m]: true } };
    assert.deepEqual((await fire('execute.after', { result })).result, clean);
    const messages = [{ role: 'tool', content: result }];
    const e = await fire('http.request', { request: post({ messages }) });
    assert.deepEqual((await e.request.json()).messages, [{ role: 'tool', content: clean }]);
  });

  it('redacts a body that is not JSON', async () => {
    const e = await (await fresh())('http.request', { request: post(`raw ${FAKE.custom}`) });
    assert.equal(await e.request.text(), `raw ${m}`);
  });

  it('leaves clean content, model output and inline files alone', async () => {
    const fire = await fresh();
    const s = FAKE.custom;
    const messages = [{ content: 'ok', tool_calls: [{ function: { arguments: s } }] }, { type: 'thinking', signature: 's', thinking: s }, { url: `data:image/png;base64,${s}` }];
    const request = post({ messages });
    assert.equal((await fire('http.request', { request })).request, request);
  });

  it('redacts look-alikes of inline files and signed blocks', async () => {
    const messages = [{ content: `data: ${FAKE.custom}` }, { content: { signature: 'x', token: FAKE.custom } }];
    const e = await (await fresh())('http.request', { request: post({ messages }) });
    assert.deepEqual((await e.request.json()).messages, [{ content: `data: ${m}` }, { content: { signature: 'x', token: m } }]);
  });

  it('never changes the model name or provider credentials, even if .env contains them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hushout-model-'));
    writeFileSync(join(dir, '.env'), `LLM_MODEL=some-model-9-5-20250929xyz\nMCP_TOKEN=${FAKE.custom}\n`);
    const fire = await load(createPlugin({}), dir);
    const body = { model: 'some-model-9-5-20250929xyz', mcp_servers: [{ authorization_token: FAKE.custom }], messages: [{ role: 'user', content: FAKE.custom }] };
    const sent = await (await fire('http.request', { request: post(body) })).request.json();
    assert.deepEqual(sent, { ...body, messages: [{ role: 'user', content: '[REDACTED:env:MCP_TOKEN]' }] });
  });

  it('stops a compressed request', async () => {
    const request = new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-encoding': 'gzip' }, body: 'x' });
    await assert.rejects((await fresh())('http.request', { request }), /compressed/);
  });

  it('handles system text in other shapes and keeps binary results intact', async () => {
    const fire = await fresh();
    assert.equal((await fire('context', { system: `a ${FAKE.custom}` })).system, `a ${m}`);
    assert.deepEqual((await fire('context', { system: [`a ${FAKE.custom}`] })).system, [`a ${m}`]);
    const result = { data: new Uint8Array([1, 2]), at: new Date() };
    const e = await fire('context', { messages: [{ role: 'tool', content: [{ type: 'tool-result', result }] }] });
    assert.equal(e.messages[0].content[0].result, result);
  });

  it('stops a request it cannot read', async () => {
    const fire = await fresh();
    await assert.rejects(fire('http.request', { request: { url: 'x', body: FAKE.custom } }), /withheld/);
  });

  it('with prompt scanning off, the final request keeps what the user typed', async () => {
    const request = post({ messages: [{ role: 'user', content: FAKE.custom }] });
    assert.equal((await (await fresh({ HUSHOUT_PROMPT_SCAN: 'off' }))('http.request', { request })).request, request);
  });

  it('stops everything, with a reason, when OpenCode refuses a hook', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const hooks: Record<string, Hook> = {};
    await createPlugin({}).setup({
      location: { directory: cwd },
      tool: {
        hook: () => {
          throw new TypeError('not a function');
        },
      },
      session: { hook: (name, fn) => void (hooks[name] = fn) },
    });
    for (const name of ['prompt', 'context', 'http.request']) await assert.rejects(hooks[name]!({}), /execute\.before, execute\.after/);
    assert.equal(log.mock.callCount(), 1);
  });
});
