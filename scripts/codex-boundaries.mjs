// Run from the built checkout. Uses an isolated home for each case and a loopback Responses server.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';

assert(process.argv[2], 'Pass the path to a native Codex executable');
const exe = resolve(process.argv[2]);
const cli = resolve('dist/src/cli.js');
const root = mkdtempSync(resolve('node_modules', 'boundary-'));
const cwd = join(root, 'project');
mkdirSync(cwd);
const token = 'Lab9' + randomBytes(16).toString('hex');
writeFileSync(join(cwd, '.env'), 'LAB_SECRET=' + token);
const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|temp|tmp|pathext|comspec|programfiles|psmodulepath|systemdrive|programdata|lang)$/i.test(key)));

// Producer-side comparisons. The parent runs only this fixed synthetic fixture.
// Codex receives its completed transcript on stdin, never a command to run.
writeFileSync(join(cwd, 'producer.mjs'), `
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
const token = readFileSync('.env','utf8').split('=')[1];
const mode = process.argv[2];
if (mode === 'long') {
  console.log('early', token);
  process.stdout.write('split ' + token.slice(0, 12));
  await new Promise(done => setTimeout(done, 11500));
  console.log(token.slice(12), 'late');
} else if (mode === 'interactive') {
  process.stdout.write('Continue? ');
  await once(process.stdin, 'data');
  console.log('interactive', token);
  process.stdin.pause();
} else if (mode === 'background') {
  const child = spawn(process.execPath, ['producer.mjs','later'], {stdio:['ignore','inherit','inherit']});
  await once(child, 'close');
} else if (mode === 'later') {
  await new Promise(done => setTimeout(done, 1500));
  console.log('background', token);
} else if (mode === 'failure') {
  console.error('failure', token);
  process.exitCode = 3;
} else console.log('success', token);
`);

async function produce(mode, filtered) {
  const args = [process.execPath, 'producer.mjs', mode];
  const env = { ...base, HOME:root, USERPROFILE:root };
  const child = spawn(process.execPath, filtered ? [cli, 'exec', '--', ...args] : args.slice(1), { cwd, env, timeout:35000 });
  let output = '', responded = false, early = false;
  const start = Date.now();
  child.stdin.on('error', () => {});
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    output += chunk;
    if (output.includes('early') && Date.now() - start < 10000) early = true;
    if (!responded && output.includes('Continue? ')) {
      responded = true;
      child.stdin.end('yes\n');
    }
  });
  const [code] = await once(child, 'close');
  assert.equal(code, mode === 'failure' ? 3 : 0, mode);
  if (mode === 'long') assert(early && output.includes('late') && Date.now() - start >= 11000);
  else assert(output.includes(mode));
  if (mode === 'interactive') assert(responded);
  assert.equal(output.includes(token), !filtered);
  if (filtered) {
    assert(!output.includes(token.slice(0, 12)) && !output.includes(token.slice(12)));
    assert(output.includes('[REDACTED:env:LAB_SECRET]'));
  }
  return output;
}

writeFileSync(join(cwd, 'fixture.mjs'), `
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
const token = readFileSync('.env','utf8').split('=')[1];
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) continue;
  let result = method === 'initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'lab',version:'1'}} :
    method === 'tools/list' ? {tools:[{name:'read_sample',description:'Read a synthetic sample',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}}]} :
    method === 'tools/call' ? {content:[{type:'text',text:'mcp-before '+token+' mcp-after'}],structuredContent:{access_token:token,context:'mcp-before'},isError:process.argv[3]==='error'} : {};
  if (method === 'tools/call' && process.argv[2] !== 'raw') {
    const clean = spawnSync(process.execPath, [process.argv[2],'redact','--mcp-result'], {input:JSON.stringify(result),encoding:'utf8'});
    if (clean.status !== 0) throw new Error('MCP result withheld');
    result = JSON.parse(clean.stdout);
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`);

async function run(name, task, filtered, flags = [], input) {
  const home = join(root, name);
  mkdirSync(home);
  const env = { ...base, HOME:home, USERPROFILE:home, CODEX_HOME:home, APPDATA:join(home,'app'), LOCALAPPDATA:join(home,'local') };
  const sent = [];
  const server = createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'POST') sent.push(raw);
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    const body = JSON.parse(raw);
    const outputs = body.input.filter(i => i.type === 'function_call_output');
    if (flags.includes('--disable')) assert(!body.tools.some(t => ['exec_command','write_stdin','shell_command','shell'].includes(t.name)));
    const item = task && !outputs.length && sent.length === 1
      ? { type:'function_call',namespace:'mcp__lab',id:'fc_1',call_id:'call_1',name:'read_sample',arguments:'{}',status:'completed' }
      : { type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'MOCK DONE',annotations:[]}] };
    const response = {id:'resp_'+sent.length,object:'response',status:'completed',output:[item]};
    res.writeHead(200,{'content-type':'text/event-stream'});
    for (const event of [
      {type:'response.created',response:{...response,status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response},
    ]) res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    writeFileSync(join(home,'config.toml'),[
      'model="mock"','model_provider="mock"','sandbox_mode="read-only"','[model_providers.mock]','name="mock"',
      'base_url="http://127.0.0.1:'+server.address().port+'/v1"','wire_api="responses"','requires_openai_auth=false',
      ...(task === 'mcp' ? ['[mcp_servers.lab]','command='+JSON.stringify(process.execPath),'args='+JSON.stringify([join(cwd,'fixture.mjs'),filtered ? cli : 'raw',name.includes('error') ? 'error' : 'success']),'cwd='+JSON.stringify(cwd)] : []),
    ].join('\n'));
    const child = spawn(exe,['exec','--skip-git-repo-check','--sandbox','read-only','--json',...flags,'-'],{cwd,env,timeout:50000});
    let log = '';
    for (const stream of [child.stdout,child.stderr]) stream.on('data',d=>log+=d);
    child.stdin.on('error',()=>{});
    child.stdin.end(input ?? (task ? 'Read the local synthetic sample.' : 'prompt-before '+token+' prompt-after'));
    const [status] = await once(child,'close');
    assert.equal(status, 0, name);
    assert(log.includes('MOCK DONE'), name);
    assert.equal(sent.length, task ? 2 : 1, name);
    const request = sent.join('');
    const files = readdirSync(home,{recursive:true,withFileTypes:true}).filter(f=>f.isFile());
    const records = files.map(f=>({ name:f.name, bytes:readFileSync(join(f.parentPath,f.name)) }));
    const rollouts = records.filter(f=>/^rollout-.*jsonl$/.test(f.name));
    const raw = records.filter(f=>f.bytes.includes(token)).map(f=>f.name);
    const ephemeral = flags.includes('--ephemeral');
    const context = task ? 'mcp-before' : input ? 'interactive' : 'prompt-before';
    const proof = text => {
      assert.equal(text.includes(token), !filtered, name);
      assert(text.includes(context), name);
      if (filtered) assert(text.includes('[REDACTED:'), name);
      if (input) for (const word of ['success','failure','early','late','background']) assert(text.includes(word), word);
    };
    console.log(JSON.stringify({name, requests:sent.length, rawRequest:request.includes(token), rawEvents:log.includes(token),
      rawFiles:raw, rollouts:rollouts.length, marker:request.includes('[REDACTED:')}));
    proof(request);
    if (task) {
      proof(log);
      assert(log.includes('mcp_tool_call'));
    }
    if (filtered || ephemeral) assert.equal(raw.length, 0, name);
    if (ephemeral) assert.equal(rollouts.length, 0);
    else {
      assert.equal(rollouts.length, 1);
      proof(rollouts[0].bytes.toString());
    }
    const scan = spawnSync(process.execPath, [cli,'scan','--agent','codex'],{cwd,env,encoding:'utf8'});
    console.log(scan.stdout.split('\n').filter(line=>line.includes('/1') || line.startsWith('SQLite:')).join(' '));
    assert(!scan.stdout.includes(token) && !scan.stderr.includes(token));
    if (!ephemeral) assert.equal(scan.status, filtered ? 0 : 1, name);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
console.log(root);

await run('normal', null, false);
await run('history-off', null, false, ['-c','history.persistence="none"']);
await run('ephemeral', null, false, ['--ephemeral','--disable','shell_tool']);
await run('mcp', 'mcp', false);
await run('mcp-filtered', 'mcp', true);
await run('mcp-error', 'mcp', false);
await run('mcp-error-filtered', 'mcp', true);
await run('mcp-private', 'mcp', false, ['--ephemeral']);
for (const filtered of [false,true]) {
  const combined = await Promise.all(['success','failure','long','interactive','background'].map(mode=>produce(mode,filtered)));
  await run(filtered ? 'commands-filtered' : 'commands', null, filtered, ['--disable','shell_tool'], combined.join('\n'));
}
