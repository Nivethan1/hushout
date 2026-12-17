// Windows lab probe. Supply a local codex.exe path. Uses a fresh home, no login, no tool calls.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Pass the path to codex.exe');
const exe = resolve(process.argv[2]);
const root = mkdtempSync(resolve('node_modules', 'hushout-probe-'));
const cwd = join(root, 'project');
mkdirSync(cwd);
const fake = 'opaque-A9z+lab/42!';
const hex = Buffer.from(fake).toString('hex');
writeFileSync(join(cwd, '.env'), 'LAB_SECRET=' + fake);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(path|systemroot|windir|temp|tmp|pathext|comspec|programfiles|psmodulepath)$/i.test(k)));
const results = [];
for (const mode of ['raw', 'filtered']) {
  const home = join(root, mode);
  mkdirSync(home);
  const isolated = { ...env, CODEX_HOME: home, HOME: home, USERPROFILE: home };
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).input);
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'MOCK DONE', annotations: [] }] };
    const response = { id: 'resp_1', object: 'response', status: 'completed', output: [item] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    writeFileSync(join(home, 'config.toml'), [
      'model="mock"', 'model_provider="mock"', 'sandbox_mode="read-only"', '[model_providers.mock]',
      'name="mock"', 'base_url="http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api="responses"', 'requires_openai_auth=false',
    ].join('\n'));
    let input = 'Synthetic probe before ' + hex + ' after';
    if (mode === 'filtered') {
      const filter = spawnSync(process.execPath, [resolve('dist/src/cli.js'), 'redact'], { input, cwd, env: isolated, encoding: 'utf8' });
      assert.equal(filter.status, 0);
      input = filter.stdout;
    }
    const proc = spawn(exe, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '-'],
      { cwd, env: isolated, timeout: 40000, stdio: ['pipe', 'ignore', 'ignore'] });
    proc.stdin.end(input);
    const [status] = await once(proc, 'close');
    assert.equal(status, 0);
    assert.ok(requests.length > 0);
    const rollouts = readdirSync(home, { recursive: true }).filter(f => /rollout-.*jsonl$/.test(f))
      .map(f => readFileSync(join(home, f), 'utf8')).join('');
    const summarize = t => ({ context: t.includes('Synthetic probe before '), hex: t.includes(hex),
      marker: t.includes('[REDACTED:env:LAB_SECRET]') });
    const request = summarize(JSON.stringify(requests));
    console.log(mode, requests.length, { request, rollout: summarize(rollouts) });
    assert.deepEqual(summarize(rollouts), request, 'the saved rollout must independently match the expected request');
    results.push(request);
  } finally {
    server.close();
  }
}
assert.deepEqual(results, [{ context: true, hex: true, marker: false }, { context: true, hex: false, marker: true }]);
