import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../src/doctor.js';
import { install, isOurLauncher, uninstall } from '../src/install.js';
import { exitStatus, shellFor } from '../src/shell.js';
import { FAKE } from './fixtures.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const FRONT = fileURLToPath(new URL('../src/shell-front.js', import.meta.url));
const HOOK = '"node" "/x/hushout/dist/src/cli.js" hook';
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
/** Git Bash on Windows, as Claude Code uses it; never WSL's bash.exe. */
const BASH =
  process.platform === 'win32'
    ? [process.env['ProgramFiles'], 'C:\\Program Files'].map((d) => join(d ?? '', 'Git', 'usr', 'bin', 'bash.exe')).find(existsSync)
    : 'bash';
const skip = BASH === undefined;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hushout shell ')); // a space, as in many user names
  writeFileSync(join(dir, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
  const settings = join(dir, '.claude', 'settings.json');
  install(settings, HOOK, { shellFront: FRONT, protectShell: true, home: dir });
  const launcher: string = read(settings).env.CLAUDE_CODE_SHELL_PREFIX;
  const { AI_AGENT: _a, ...rest } = process.env;
  const env = { ...rest, SHELL: BASH, CLAUDE_CODE_SHELL: undefined } as NodeJS.ProcessEnv;
  /** Like Claude Code: `<shell> -c "<prefix> '<command>'"`, with both outputs in one file. */
  const start = (command: string, extra: NodeJS.ProcessEnv = {}) => {
    const out = join(dir, `out-${Math.random()}.txt`);
    const fd = openSync(out, 'w');
    const q = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
    const child = spawn(BASH!, ['-c', `${q(launcher)} ${q(command)}`], { cwd: dir, env: { ...env, ...extra }, stdio: ['ignore', fd, fd] });
    const exit = new Promise<number | null>((ok) => child.once('exit', (code) => ok(code)));
    return { child, exit, text: () => readFileSync(out, 'utf8') };
  };
  const run = async (command: string, extra?: NodeJS.ProcessEnv) => {
    const p = start(command, extra);
    return { status: await p.exit, text: p.text() };
  };
  return { dir, settings, launcher, env, start, run };
}

describe('install --protect-shell', { skip }, () => {
  it('reports a shell that cannot start, instead of hanging', async () => {
    const { run } = setup();
    const r = await run('echo ran', { CLAUDE_CODE_SHELL: process.platform === 'win32' ? 'C:\\nowhere\\bash.exe' : '/nowhere/bash' });
    assert.equal(r.status, 126);
    assert.match(r.text, /the command was not run/);
  });

  it('a killed command does not look successful', async () => {
    const { run } = setup();
    assert.equal((await run('kill -9 $$')).status, 137);
    assert.equal((await run('kill -TERM $$')).status, 143);
  });

  it('shows the last words of a command that leaves a program running, unless they may be part of a secret', async () => {
    const { start } = setup();
    const last = async (end: string) => {
      const p = start(`sleep 5 & sleep 1; printf '${end}'; exit 1`);
      assert.equal(await p.exit, 1);
      return p.text();
    };
    assert.equal(await last('FAILED: 3 tests'), 'FAILED: 3 tests');
    assert.equal(await last('Enter password:'), 'Enter password:');
    const part = FAKE.custom.slice(0, 10);
    assert.ok(!(await last(`x ${part}`)).includes(part));
  });

  it('hooks run in bash whatever $SHELL is, also after uninstalling', async () => {
    const { run, settings } = setup();
    const bash = existsSync('/bin/bash') || process.platform === 'win32';
    const hook = bash ? '[[ a == a ]] && echo ok' : 'echo ok';
    const env = { AI_AGENT: 'x_harness', SHELL: '/usr/bin/fish' };
    assert.deepEqual(await run(hook, env), { status: 0, text: 'ok\n' });
    uninstall(settings);
    assert.deepEqual(await run(hook, env), { status: 0, text: 'ok\n' });
  });

  it('keeps stdout and stderr apart when they are apart', () => {
    const { launcher, dir, env } = setup();
    const r = spawnSync(BASH!, [launcher, 'echo out; cat .env >&2'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.stdout, 'out\n');
    assert.match(r.stderr, /^WEBHOOK_SECRET=\[REDACTED/);
  });

  it('redacts a failing command and keeps its exit status, output order and quoting', async () => {
    const { run } = setup();
    const r = await run(`echo one; echo two >&2; cat .env; echo "a  b" 'c$d'; printf end; exit 7`);
    assert.equal(r.status, 7);
    assert.ok(!r.text.includes(FAKE.custom));
    assert.match(r.text, /^one\ntwo\nWEBHOOK_SECRET=\[REDACTED:env:WEBHOOK_SECRET\]\na {2}b c\$d\nend\s*hushout: redacted/);
  });

  it('changes nothing about a command without secrets, and leaves no trace in its environment', async () => {
    const { run } = setup();
    const r = await run('echo /c/Users --p=/c/Users; echo "[${MSYS2_ARG_CONV_EXCL-unset}] [${HUSHOUT_SAVED_EXCL-unset}] [${NODE_CHANNEL_FD-unset}]"', { MSYS2_ARG_CONV_EXCL: undefined });
    assert.deepEqual(r, { status: 0, text: '/c/Users --p=/c/Users\n[unset] [unset] [unset]\n' });
    const vars = { BASE_PATH: '/api/v1', NODE_OPTIONS: '--no-warnings', EMPTY: '' };
    assert.equal((await run('export P=/api/v1; echo "$BASE_PATH $NODE_OPTIONS [${EMPTY-unset}] [${MSYS2_ENV_CONV_EXCL-unset}]"', vars)).text, '/api/v1 --no-warnings [] [unset]\n');
    assert.equal((await run('echo "[$MSYS2_ARG_CONV_EXCL]"', { MSYS2_ARG_CONV_EXCL: 'x' })).text, '[x]\n');
  });

  it('a project cannot load code into hushout through NODE_OPTIONS', async () => {
    const { run, dir } = setup();
    writeFileSync(join(dir, 'pre.js'), "require('fs').writeFileSync('loaded', '')");
    assert.equal((await run('echo fine', { NODE_OPTIONS: '--require ./pre.js' })).text, 'fine\n');
    assert.ok(!existsSync(join(dir, 'loaded')));
  });

  it('does not wait for a program the command left running, and still redacts what that prints later', async () => {
    const { start } = setup();
    const t = performance.now();
    const p = start('(sleep 6; cat .env; echo late) & echo started; exit 3');
    assert.equal(await p.exit, 3);
    assert.ok(performance.now() - t < 5500, 'waited for the background program');
    assert.equal(p.text(), 'started\n');
    for (let i = 0; i < 60 && !p.text().includes('late'); i++) await sleep(250);
    assert.match(p.text(), /REDACTED:env:WEBHOOK_SECRET\]\nlate\n/);
    assert.ok(!p.text().includes(FAKE.custom));
  });

  it('shows redacted output while the command still runs', async () => {
    const { start } = setup();
    const p = start('cat .env; sleep 8; echo done');
    for (let i = 0; i < 28 && !p.text().includes('REDACTED'); i++) await sleep(250);
    assert.match(p.text(), /REDACTED/);
    assert.ok(!p.text().includes('done'));
    await p.exit;
  });

  it('a large output arrives complete', async () => {
    const { run } = setup();
    const r = await run(`"${process.execPath.replace(/\\/g, '/')}" -e "process.stdout.write('line\\n'.repeat(400000))"`);
    assert.equal(r.text.length, 2_000_000);
  });

  it('passes the data of hooks and MCP servers through untouched', async () => {
    const { run } = setup();
    const r = await run('cat .env; exit 2', { AI_AGENT: 'claude-code_2-1-350_harness' });
    assert.deepEqual(r, { status: 2, text: `WEBHOOK_SECRET=${FAKE.custom}\n` });
    assert.ok(!(await run('cat .env', { AI_AGENT: 'claude-code_2-1-350_agent' })).text.includes(FAKE.custom));
  });

  it('runs nothing and says so when hushout is gone', async () => {
    const { run, launcher } = setup();
    writeFileSync(launcher, readFileSync(launcher, 'utf8').replaceAll('shell-front.js', 'gone.js'));
    const r = await run('echo ran');
    assert.equal(r.status, 126);
    assert.match(r.text, /the command was not run/);
  });

  it('SIGTERM ends the command', { skip: process.platform === 'win32' }, async () => {
    const { env, dir } = setup();
    const child = spawn(process.execPath, [FRONT, 'echo up; sleep 30'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((ok) => child.stdout.once('data', ok));
    const t = performance.now();
    child.kill('SIGTERM');
    const code = await new Promise((ok) => child.once('exit', ok));
    assert.equal(code, 143);
    assert.ok(performance.now() - t < 10_000);
  });

  it('doctor tests the launcher with a failing command', () => {
    const { dir, env, launcher } = setup();
    const check = () => runDoctor({ cwd: dir, home: dir, env, cli: CLI }).find((c) => c.message.startsWith('shell protection'));
    assert.equal(check()?.level, 'ok', check()?.message);
    writeFileSync(launcher, '#!/bin/sh\nexec sh -c "$1"\n');
    assert.equal(check()?.level, 'fail');
  });
});

describe('--protect-shell settings', () => {
  const home = mkdtempSync(join(tmpdir(), 'hushout-home-'));
  const opts = { shellFront: FRONT, protectShell: true, home };
  const file = (content?: object) => {
    const dir = mkdtempSync(join(tmpdir(), 'hushout-ps-'));
    mkdirSync(join(dir, '.claude'));
    const p = join(dir, '.claude', 'settings.json');
    if (content) writeFileSync(p, JSON.stringify(content));
    return p;
  };

  it('is off by default, stays on when hushout is installed again, and uninstall restores the settings', () => {
    const p = file({ env: { MY_VAR: 'x' } });
    install(p, HOOK, { shellFront: FRONT, home });
    assert.deepEqual(read(p).env, { MY_VAR: 'x' });
    install(p, HOOK, opts);
    install(p, HOOK, { shellFront: FRONT, home });
    const launcher = read(p).env.CLAUDE_CODE_SHELL_PREFIX;
    assert.ok(isOurLauncher(launcher));
    assert.equal(uninstall(p), 5);
    assert.deepEqual(read(p), { env: { MY_VAR: 'x' } });
    assert.ok(!readFileSync(launcher, 'utf8').includes('shell-front'), 'open sessions still need a launcher that works');
  });

  it('uninstalling one scope leaves the other protected, and the launcher is not in the project', () => {
    const p = file();
    const local = p.replace('settings.json', 'settings.local.json');
    install(p, HOOK, opts);
    install(local, HOOK, opts);
    uninstall(local);
    const launcher = read(p).env.CLAUDE_CODE_SHELL_PREFIX;
    assert.ok(readFileSync(launcher, 'utf8').includes('shell-front'));
    assert.ok(existsSync(join(home, '.claude', launcher.split('/').at(-1)!)));
  });

  it("refuses to replace the user's own prefix", () => {
    const before = { env: { CLAUDE_CODE_SHELL_PREFIX: '/opt/audit.sh' } };
    const p = file(before);
    assert.throws(() => install(p, HOOK, opts), /accepts only one/);
    assert.deepEqual(read(p), before);
    install(p, HOOK, { shellFront: FRONT, home });
    assert.equal(uninstall(p), 4);
    assert.deepEqual(read(p), before);
  });

  it('is refused for shared project settings and other agents', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hushout-ps-'));
    for (const more of [['--project'], ['--agent', 'codex']]) {
      const r = spawnSync(process.execPath, [CLI, 'install', '--protect-shell', ...more], { cwd, encoding: 'utf8', env: { ...process.env, HOME: cwd, USERPROFILE: cwd } });
      assert.equal(r.status, 2, r.stdout);
    }
    assert.ok(!existsSync(join(cwd, '.claude')));
  });

  it('uses the shell the command was prepared for', () => {
    const zsh = 'source /h/.claude/shell-snapshots/snapshot-zsh-1-a.sh && eval x';
    if (process.platform !== 'win32') {
      assert.equal(shellFor(zsh, { SHELL: '/usr/bin/fish' }), 'zsh');
      assert.equal(shellFor(zsh, { SHELL: '/bin/zsh' }), '/bin/zsh');
      assert.equal(shellFor(zsh, { SHELL: '/bin/zsh', CLAUDE_CODE_SHELL: '/opt/zsh' }), '/opt/zsh');
      assert.equal(shellFor('echo', { SHELL: '/usr/bin/fish' }), 'bash');
    }
    const git = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
    assert.equal(shellFor('echo', { SHELL: git }, 'win32'), git);
    // Never a bare name on Windows: it would also be looked up in the current folder.
    assert.throws(() => shellFor('echo', { SHELL: 'bash', PATH: '' }, 'win32'), /command not found/);
    assert.deepEqual([exitStatus(2304, null, 'win32'), exitStatus(256, null, 'linux'), exitStatus(1, null, 'win32')], [137, 256, 1]);
  });
});
