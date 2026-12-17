// Windows lab only. Arguments: codex.exe, dedicated lab CODEX_HOME with manually
// reviewed hooks and a loopback mock provider, disposable project parent directory.
import { createInterface } from 'node:readline';
import { agentHookCommand } from '../dist/src/agents/setup.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

assert(process.argv[4], 'Pass codex.exe, isolated lab home, and lab project parent');
const [exe, home, parent] = process.argv.slice(2,5).map(p => resolve(p));
const config = readFileSync(join(home,'config.toml'),'utf8');
assert(/base_url\s*=\s*"http:\/\/127\.0\.0\.1:9\/v1"/.test(config) && /model_provider\s*=\s*"mock"/.test(config));
assert(!existsSync(join(home,'auth.json')));
const cwd = mkdtempSync(join(parent,'hushout-'));
const token = 'Lab9' + randomBytes(16).toString('hex');
const hex = Buffer.from(token).toString('hex');
const sample = 'gh' + 'p_' + 'Demo8x'.repeat(6);
writeFileSync(join(cwd,'.env'), 'PORT=8342\nLAB_SECRET=' + token + '\n');
const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|temp|tmp|pathext|comspec|programfiles|psmodulepath|systemdrive|programdata|lang)$/i.test(key)));
const env = { ...base, HOME:cwd, USERPROFILE:cwd, CODEX_HOME:home, APPDATA:join(cwd,'app'), LOCALAPPDATA:join(cwd,'local') };
const opaque = 'Fixture8' + randomBytes(14).toString('hex');
writeFileSync(join(cwd,'opaque.txt'),opaque);
const markers = '[REDACTED:env:LAB_SECRET]';
const leaks = t => [token,hex,sample,opaque].some(s=>t.includes(s));
const patch = '*** Begin Patch\n*** Add File: probe.txt\n+X=' + markers + '\n*** End Patch';
const cli = resolve('dist/src/cli.js');
const quoted = path => "'" + path.replaceAll("'", "''") + "'";
const node = '& ' + quoted(process.execPath);
const wrap = node + ' ' + quoted(cli) + ' exec -- ' + quoted(process.execPath);
writeFileSync(join(cwd,'sample.mjs'), `
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const token = readFileSync('.env','utf8').split('LAB_SECRET=')[1].trim();
const mode = process.argv[2];
if (mode === 'background') {
  const child = spawn(process.execPath, ['sample.mjs','later'], {stdio:['ignore','inherit','inherit']});
  await new Promise(done=>child.once('close',done));
} else if (mode === 'interactive') {
  console.log('8342',token,'ready');
  process.stdin.once('data',()=>{ console.log('answered',token); process.stdin.pause(); });
} else if (mode === 'hex') {
  console.log('8342',Buffer.from(token).toString('hex'));
} else {
  console.log('8342',token,'early');
  process.stdout.write('split '+token.slice(0,12));
  await new Promise(done=>setTimeout(done,12000));
  console.log(token.slice(12),'late');
  process.exitCode = 3;
}
`);

async function verifyPrompt() {
  let requests = 0;
  const server = createServer((req,res) => {
    requests++;
    res.writeHead(400).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const child = spawn(exe,['app-server','-c','model_provider="mock"','-c','model_providers.mock.base_url="http://127.0.0.1:'+server.address().port+'/v1"'],{cwd,env,timeout:45000});
  const send = (id,method,params)=>child.stdin.write(JSON.stringify({id,method,params})+'\n');
  child.stderr.resume();
  child.stdin.on('error',()=>{});
  let complete = false, blocked = false, ready = false, trusted = false;
  try {
    send(1,'initialize',{clientInfo:{name:'hushout_lab',title:'Hushout lab',version:'1.0'},capabilities:{experimentalApi:true}});
    for await (const line of createInterface({input:child.stdout})) {
      const {id,result,method,params,error} = JSON.parse(line);
      assert(!error, 'Codex app-server error during lab preflight');
      if (id===1) {
        send(undefined,'initialized',{});
        send(2,'hooks/list',{cwds:[cwd]});
      } else if (id===2) {
        const hooks = result.data[0].hooks;
        const command = agentHookCommand('codex',cli);
        trusted = ['preToolUse','postToolUse','userPromptSubmit'].every(event =>
          hooks.some(h=>h.eventName===event && h.command===command && h.enabled && !h.async && h.trustStatus==='trusted'));
        assert(trusted,'Review all three installed lab hooks in /hooks');
        send(3,'windowsSandbox/readiness',{});
      } else if (id===3) {
        ready = result.status==='ready';
        assert(ready,'No ready Windows sandbox in this lab');
        send(4,'thread/start',{cwd,model:'mock',modelProvider:'mock',sandbox:'read-only'});
      } else if (id===4) {
        send(5,'turn/start',{threadId:result.thread.id,input:[{type:'text',text:'Check synthetic '+sample}]});
      }
      if (method === 'hook/completed' && params.run.eventName==='userPromptSubmit' && params.run.status==='blocked') {
        blocked = params.run.entries.some(e=>e.text.includes('hushout: this prompt was NOT sent'));
      }
      if (method === 'turn/completed') { complete=true; break; }
    }
  } finally {
    child.stdin.end();
    server.closeAllConnections();
    server.close();
  }
  console.log(JSON.stringify({name:'prompt',trusted,ready,complete,blocked,requests}));
  assert(complete && blocked && requests===0);
}

const serverFixture = join(cwd,'tool.mjs');
writeFileSync(serverFixture, `
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const token = readFileSync('opaque.txt','utf8');
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'lab',version:'1'}} :
    method === 'tools/list' ? {tools:[{name:'read_sample',description:'Read a synthetic sample',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}}]} :
    method === 'tools/call' ? {content:[{type:'text',text:'8342 '+token}],structuredContent:{access_token:token,port:8342},isError:process.argv[2]==='error'} : {};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`);

async function run(name,cmd) {
  const mcp = name.startsWith('mcp');
  const edit = name === 'patch' || name === 'sandbox';
  const interactive = name.startsWith('interactive');
  const sent = [], outputs = [];
  const server = createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'POST') sent.push(raw);
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    const body = JSON.parse(raw);
    const results = body.input.filter(i=>i.type.endsWith('_call_output'));
    outputs.push(...results.map(o=>JSON.stringify(o.output)));
    const n = sent.length;
    const last = outputs.at(-1) ?? '';
    const session = /session ID (\d+)/i.exec(last);
    const poll = session && n < 7;
    let item = { type:'message',id:'msg_'+n,role:'assistant',status:'completed',content:[{type:'output_text',text:'MOCK DONE',annotations:[]}] };
    if (n === 1 && edit) {
      item = { type:'custom_tool_call',id:'ct_1',call_id:'call_1',name:'apply_patch',input:name==='patch' ? patch : patch.replace(markers,'ordinary'),status:'completed' };
    } else if (n===1 && mcp) {
      item = {type:'function_call',id:'fc_1',call_id:'call_1',name:'read_sample',namespace:'mcp__lab',arguments:'{}',status:'completed'};
    } else if (poll || (n === 1 && cmd)) {
      const args = poll ? { session_id:Number(session[1]),chars:interactive && n===2 ? 'yes\n' : '',yield_time_ms:5000 } : { cmd, tty:interactive, yield_time_ms:1000 };
      item = {type:'function_call',id:'fc_'+n,call_id:'call_'+n,name:poll?'write_stdin':'exec_command',arguments:JSON.stringify(args),status:'completed'};
    }
    const response = { id:'resp_'+n,object:'response',status:'completed',output:[item] };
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
    // The patch model name selects tool metadata only. Every request uses the local mock.
    const args = ['exec','--skip-git-repo-check','--sandbox','read-only','--json','-m',edit?'gpt-6.3-astra':'mock',
      '-c','model_provider="mock"','-c','model_providers.mock.base_url="http://127.0.0.1:'+server.address().port+'/v1"','-'];
    if (mcp) args.splice(-1,0,'-c','mcp_servers.lab.command='+JSON.stringify(process.execPath),
      '-c','mcp_servers.lab.args='+JSON.stringify([serverFixture,name==='mcp-error'?'error':'success']),'-c','mcp_servers.lab.cwd='+JSON.stringify(cwd));
    const child = spawn(exe,args,{cwd,env,timeout:65000});
    let log = '';
    for (const stream of [child.stdout,child.stderr]) stream.on('data',d=>log+=d);
    child.stdin.on('error',()=>{});
    child.stdin.end('Read the synthetic sample.');
    const [status] = await once(child,'close');
    const id = /"thread_id":"([a-f0-9-]+)"/.exec(log)?.[1];
    const files = id && existsSync(join(home,'sessions')) ? readdirSync(join(home,'sessions'),{recursive:true}).filter(f=>f.endsWith(id+'.jsonl')) : [];
    const rollout = files.map(f=>readFileSync(join(home,'sessions',f),'utf8')).join('');
    const out = outputs.join('');
    const denied = /hushout: this apply_patch call would write/.test(out);
    const rejected = /rejected|denied|read.only|approval request failed/i.test(out) && !denied;
    const long = /^(long|background|interactive)/.test(name);
    const observed = sent.length>=3 && out.includes('session ID') && out.includes(interactive ? 'answered' : 'late');
    const request = sent.join('');
    const diagnostic = name.endsWith('-raw') || name==='mcp-error';
    const wrapped = name.endsWith('-wrapped');
    const marker = out.includes(mcp ? '[REDACTED:credential-field]' : markers);
    const proof = name==='failure' ? log.includes('"status":"failed"') :
      name==='success' ? log.includes('"status":"completed"') :
      mcp ? log.includes('"mcp_tool_call"') : true;
    const ran = proof && status===0 && sent.length>=2 && log.includes('MOCK DONE') && files.length===1;
    const patchOK = !existsSync(join(cwd,'probe.txt')) && (name==='patch' ? denied : rejected);
    const pieces = [token.slice(0,12),token.slice(12)];
    const context = out.includes('8342') && (!long || observed);
    const clean = !leaks(request) && (!wrapped || !pieces.some(v=>(request+log+rollout).includes(v)));
    const success = ran && (edit ? patchOK && clean : context && (diagnostic ? leaks(request) || marker : marker && clean));
    const outcome = !success ? 'inconclusive or regression' : diagnostic && leaks(request) ? 'observed gap' : 'verified';
    console.log(JSON.stringify({name,status,requests:sent.length,rawRequest:leaks(request),rawEvents:leaks(log),
      rawRollout:files.length?leaks(rollout):null,marker,context,denied,rejected,outcome}));
    if (!success) process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

console.log(cwd);
await verifyPrompt();
await run('success','Get-Content .env');
await run('failure','Get-Content .env; exit 3');
await run('patch');
await run('sandbox');
await run('mcp');
await run('mcp-error');
await run('long-raw',node+' sample.mjs long');
await run('long-wrapped',wrap+' sample.mjs long');
await run('hex',node+' sample.mjs hex');
await run('interactive-raw',node+' sample.mjs interactive');
await run('interactive-wrapped',wrap+' sample.mjs interactive');
await run('background-raw',node+' sample.mjs background');
await run('background-wrapped',wrap+' sample.mjs background');
