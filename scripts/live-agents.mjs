#!/usr/bin/env node
/**
 * Runs REAL coding agents against a mock model on 127.0.0.1 and checks what they send. No login, no paid API, fake secrets only.
 *
 *   npm run build
 *   node scripts/live-agents.mjs --claude <path to claude> --codex <path to codex>      (either one, or both)
 *
 * Everything happens in a new temporary folder with its own home, so your own agent settings are not read or changed.
 * The mock asks for one tool call, records every request, then ends the turn. Each case runs without and with hushout: a
 * protected case only counts if the same case leaks without it, and if there is proof that the agent did its work: it ended normally and
 * sent the marker, or hushout's message shows that the prompt was blocked. Anything else is inconclusive, and the script fails.
 *
 * Codex runs hooks only after a person trusts them in /hooks, so this script never tests them. It covers the two ways that need no
 * hook: `hushout redact` before the prompt and `hushout exec` around a command.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { arch, homedir, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name) => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : resolve(process.argv[i + 1] ?? ''); };
const CLI = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url));
const WIN = process.platform === 'win32';
// Codex refuses to work from the system's temporary folder, so this uses a folder in the home directory.
const root = mkdtempSync(join(homedir(), '.hushout-live-'));
let project = join(root, 'my project é☃'); // spaces and Unicode on purpose
const random = (n) => randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const SECRETS = { STRIPE_SECRET_KEY: 'sk_' + 'test_' + random(28), LAB_PASSWORD: 'Zq7-' + random(18) };
const makeProject = () => { mkdirSync(project); writeFileSync(join(project, '.env'), 'PORT=3000\n' + Object.entries(SECRETS).map(([k, v]) => `${k}=${v}\n`).join('')); };
const leaks = (text) => Object.values(SECRETS).filter((v) => text.includes(v) || text.includes(Buffer.from(v).toString('hex'))).length;

const BASE = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(path|systemroot|systemdrive|windir|temp|tmp|tmpdir|pathext|comspec|programfiles|programdata|psmodulepath|lang|shell|user|username|claude_code_git_bash_path)$/i.test(k)));
const makeHome = (name) => { const home = join(root, name); mkdirSync(home); return { ...BASE, HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'local') }; };

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};

/** Anthropic Messages API: one tool call, then the end of the turn. */
function anthropic(body, step, res) {
  const used = body.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result'));
  const call = step && !used && body.tools?.length;
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  const block = call ? { type: 'tool_use', id: 'toolu_1', name: step.name, input: {} } : { type: 'text', text: '' };
  const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(step.args) } : { type: 'text_delta', text: 'MOCK DONE' };
  const stop_reason = call ? 'tool_use' : 'end_turn';
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...message, content: [call ? { ...block, input: step.args } : { type: 'text', text: 'MOCK DONE' }], stop_reason }));
  }
  sse(res, [{ type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }]);
}

/** OpenAI Responses API: the same. */
function openai(body, step, res) {
  const used = body.input.some((i) => i.type === 'function_call_output');
  const names = (body.tools ?? []).map((t) => t.name);
  const tool = names.includes('exec_command') ? ['exec_command', { cmd: step, yield_time_ms: 30000 }] : ['shell_command', { command: step }];
  const item = step && !used
    ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool[0], arguments: JSON.stringify(tool[1]), status: 'completed' }
    : { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'MOCK DONE', annotations: [] }] };
  const response = { id: 'resp_1', object: 'response', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  sse(res, [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }, { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }]);
}

/** Start the mock, run the agent, return everything the agent sent to the model. */
async function observe(step, start) {
  const sent = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'POST') sent.push(raw); // every body, also of requests the mock doesn't answer
    const model = req.url.includes('/v1/messages') && !req.url.includes('count_tokens') ? anthropic : req.url.endsWith('/responses') ? openai : undefined;
    if (req.method !== 'POST' || !model) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{}'); }
    const body = JSON.parse(raw);
    requests++;
    model(body, step, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { file, args, env, input } = start('http://127.0.0.1:' + server.address().port);
    const child = spawn(...(/\.mjs$/.test(file) ? [process.execPath, [file, ...args]] : [file, args]), { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'], shell: WIN && /\.cmd$/i.test(file), timeout: 120_000 });
    let log = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (log += d));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    const [status] = await once(child, 'close');
    return { status, requests, text: sent.join('\n'), log };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.jsonl?$/.test(f.name))
  .map((f) => { try { return readFileSync(join(f.parentPath, f.name), 'utf8'); } catch { return ''; } }).join('\n');
const hushout = (options, ...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: project, ...options, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`hushout ${args[0]}: ${r.stderr || r.stdout}`); return r.stdout; };
const version = (exe) => (spawnSync(...(/\.mjs$/.test(exe) ? [process.execPath, [exe, '--version']] : [exe, ['--version']]), { encoding: 'utf8', shell: WIN && /\.cmd$/i.test(exe), env: makeHome('version-' + random(6)) }).stdout ?? '').trim().split('\n')[0];

const rows = [];
/** `expected`: 'protected', 'blocked' (a prompt that must not be sent), or 'gap' for a documented limitation that is recorded, not judged. */
function judge(agent, name, expected, without, withIt, local) {
  const seen = leaks(without.text), after = leaks(withIt.text);
  const marker = withIt.text.includes('[REDACTED:env:');
  const worked = withIt.status === 0 && withIt.requests >= without.requests && marker;
  const blocked = withIt.requests === 0 && /this prompt was NOT sent/.test(withIt.log + local.text);
  const proven = seen > 0 && without.status === 0 && (after > 0 || (expected === 'blocked' ? blocked : worked));
  const result = !proven ? 'inconclusive' : after === 0 ? (expected === 'blocked' ? 'blocked' : 'protected') : expected === 'gap' ? 'gap' : 'LEAK';
  rows.push({ agent, name, without: `${seen} of 2`, with: `${after} of 2`, marker, requests: `${without.requests}/${withIt.requests}`, local: leaks(local.text) ? 'raw value kept' : 'clean', result });
  if (result === 'inconclusive' || result === 'LEAK') console.error(`--- ${agent}, ${name}: ${result}\n${hide(without.log).slice(-1500)}\n---\n${hide(withIt.log).slice(-1500)}`);
}
const hide = (t) => Object.entries(SECRETS).reduce((s, [k, v]) => s.replaceAll(v, `<${k}>`), t);

async function claude(exe) {
  makeProject();
  const label = 'Claude Code ' + version(exe).replace(' (Claude Code)', '');
  const run = (home, step, prompt) => observe(step, (url) => ({
    file: exe, args: ['-p', prompt, '--allowedTools', 'Bash,Read'], // rules for this throwaway home only
    env: { ...home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'lab-not-a-key', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
  }));
  const bash = (command) => ({ name: 'Bash', args: { command, description: 'Read the settings' } });
  const hex = `node -e "process.stdout.write('before '+Buffer.from(require('fs').readFileSync('.env','utf8').match(/LAB_PASSWORD=(.*)/)[1]).toString('hex')+' after')"`;
  for (const [name, expected, step, prompt] of [
    ['command succeeds', 'protected', bash('cat .env'), 'Which port does this project use?'],
    ['file read', 'protected', { name: 'Read', args: { file_path: join(project, '.env') } }, 'Which port does this project use?'],
    ['hex output of a known value', 'protected', bash(hex), 'Show the value.'],
    ['command fails', 'gap', bash('cat .env; exit 3'), 'Which port does this project use?'],
    ['failing command through hushout exec', 'protected', [bash('cat .env; exit 3'), bash(`node "${CLI.replaceAll('\\', '/')}" exec -- bash -c "cat .env; exit 3"`)], 'Which port does this project use?'],
    ['secret typed into the prompt', 'blocked', undefined, `Use ${SECRETS.STRIPE_SECRET_KEY} for the test.`],
    ['.env attached with @', 'blocked', undefined, 'Which port is in @.env ?'],
  ]) {
    const plain = makeHome('c-' + rows.length + '-off'), safe = makeHome('c-' + rows.length + '-on');
    hushout({ env: safe }, 'install');
    const [a, b] = Array.isArray(step) ? step : [step, step];
    const off = await run(plain, a, prompt), on = await run(safe, b, prompt);
    judge(label, name, expected, off, on, { text: files(safe.HOME) });
  }
}

async function codex(exe) {
  // ASCII only: in a folder with other characters, Codex's Windows sandbox started commands in C:\\ instead (0.177.4).
  project = join(root, 'codex project');
  makeProject();
  const label = 'Codex ' + version(exe).replace('codex-cli ', '');
  const run = (home, step, input) => observe(step, (url) => {
    const dir = join(home.HOME, '.codex');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.toml'), ['model="mock"', 'model_provider="mock"', 'sandbox_mode="read-only"', '[model_providers.mock]', 'name="mock"',
      `base_url="${url}/v1"`, 'wire_api="responses"', 'requires_openai_auth=false'].join('\n'));
    return { file: exe, args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-'], env: { ...home, CODEX_HOME: dir }, input };
  });
  const wrap = (command) => `"${process.execPath}" "${CLI}" exec -- ${command}`;
  const text = `Synthetic note: ${Buffer.from(SECRETS.LAB_PASSWORD).toString('hex')} and ${SECRETS.STRIPE_SECRET_KEY}. Summarise.`;
  for (const [name, step, withStep, input] of [
    ['prompt piped through hushout redact', undefined, undefined, text],
    // Not on Windows: there Codex's sandbox needs a one-time setup that a new home doesn't have, so it runs no command.
    ...(WIN ? [] : [
      ['command through hushout exec', 'cat .env', wrap('cat .env'), 'Which port?'],
      ['failing command through hushout exec', 'cat .env; exit 3', wrap('sh -c "cat .env; exit 3"'), 'Which port?'],
    ]),
  ]) {
    const plain = makeHome('x-' + rows.length + '-off'), safe = makeHome('x-' + rows.length + '-on');
    const off = await run(plain, step, input);
    const on = await run(safe, withStep, step ? input : hushout({ env: safe, input }, 'redact'));
    judge(label, name, 'protected', off, on, { text: files(safe.HOME) });
  }
}

try {
  if (!arg('claude') && !arg('codex')) throw new Error('Pass --claude <path> and/or --codex <path>');
  if (arg('claude')) await claude(arg('claude'));
  if (arg('codex')) await codex(arg('codex'));
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
const head = ['Agent', 'Case', 'Secrets sent without hushout', 'With hushout', 'Marker sent', 'Requests', 'Local session files', 'Result'];
const table = [head, head.map(() => '---'), ...rows.map((r) => [r.agent, r.name, r.without, r.with, r.marker ? 'yes' : 'no', r.requests, r.local, r.result])].map((c) => `| ${c.join(' | ')} |`).join('\n');
const report = `### ${platform()} ${release()} ${arch()}, Node ${process.version}\n\n${table}\n`;
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
if (rows.some((r) => r.result === 'LEAK')) process.exitCode = 1;
else if (rows.some((r) => r.result === 'inconclusive')) process.exitCode = 2;
