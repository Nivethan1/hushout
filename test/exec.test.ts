import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { importedDlls, isMsysProgram, msysQuote, pump, windowsCommand } from '../src/exec.js';
import { createRedactor } from '../src/redact.js';
import { StreamRedactor } from '../src/stream.js';
import { FAKE } from './fixtures.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const BEGIN = '-----BEGIN ' + 'PRIVATE KEY-----';
const BODY = 'QUJDREVGR0hJSktMTU5PUFFS';
const PEM = `${BEGIN}\n${`${BODY}\n`.repeat(5)}-----END ` + 'PRIVATE KEY-----';
/** Fake values are put together at run time, so that no scanner takes a line of this file for a credential. */
const VALUE = 'abc123' + 'def456' + 'ghi789';
const URL_PASSWORD = 'hunter2' + 'pass';
const DB_URL = `postgres://app:${URL_PASSWORD}@db/app`;
const KNOWN = [
  { name: 'WEBHOOK_SECRET', value: FAKE.custom },
  { name: 'PHRASE_SECRET', value: 'correct horse battery staple' },
  { name: 'LINES_SECRET', value: 'first-line\nsecond-line\nthird-line' },
  { name: 'UNI_PASSWORD', value: 'pässwörd-🔑-1234' },
];
const make = () => new StreamRedactor(createRedactor(KNOWN), KNOWN);
const whole = (s: string) => createRedactor(KNOWN).string(s, new Map());

/** Small seeded generator, so a failure can be repeated. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
}
const PIECES = [
  ...KNOWN.map((k) => k.value),
  ...KNOWN.map((k) => encodeURIComponent(k.value)),
  ...KNOWN.map((k) => Buffer.from(k.value).toString('base64')),
  PEM,
  FAKE.github,
  `API_TOKEN=\n"${VALUE}"`,
  `Authorization: Basic ${Buffer.from('user:pa55word!').toString('base64')}`,
  DB_URL,
  `Authorization: Bearer ${VALUE}`,
  `x-api-key: ${VALUE}`,
  `"password": "${URL_PASSWORD}&3!"`,
  'plain words', 'PORT=3000', '\n', '\r\n', '\r', ' ', '\t', 'ünïcödé 🎉', 'first-line\n', 'correct horse ', 'TOKEN', 'a'.repeat(50),
];

describe('StreamRedactor', () => {
  it('gives the same text as redacting everything at once, however it is split', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const r = random(seed);
      const text = Array.from({ length: 1 + r(25) }, () => PIECES[r(PIECES.length)]! + ['', ' ', '\n'][r(3)]).join('');
      const s = make();
      let out = '';
      for (let i = 0; i < text.length; ) {
        const n = 1 + r(40);
        out += s.push(text.slice(i, i + n));
        i += n;
      }
      assert.equal(out + s.end(), whole(text), `seed ${seed}`);
    }
  });

  it('never lets a secret through when the output pauses at any point', () => {
    const secrets = [...KNOWN.map((k) => k.value), FAKE.github, VALUE, URL_PASSWORD, BODY];
    for (const secret of [...KNOWN.map((k) => k.value), FAKE.github, `API_TOKEN= ${VALUE}`, DB_URL, PEM]) {
      const text = `before ${secret} after\nnext`;
      for (let i = 0; i <= text.length; i++) {
        const s = make();
        const out = s.push(text.slice(0, i)) + s.idle() + s.push(text.slice(i)) + s.idle() + s.end();
        for (const x of secrets) assert.ok(!out.includes(x), `split at ${i}: ${JSON.stringify(out)}`);
        assert.match(out, /^before [\s\S]*next$/);
      }
    }
  });

  it('redacts coloured assignments at every chunk boundary, including inside a colour code', () => {
    const red = '\x1b[31m';
    const reset = '\x1b[0m';
    const start = red + 'log' + reset + ' API_TOKEN=' + red;
    const text = start + VALUE + reset + '\r';
    for (let i = 0; i <= text.length; i++) {
      const s = make();
      const out = s.push(text.slice(0, i)) + s.idle() + s.push(text.slice(i)) + s.end();
      assert.equal(out, start + '[REDACTED:secret-assignment]' + reset + '\r', 'split at ' + i);
    }
    const s = make();
    assert.equal(s.push('API_TOKEN=' + red + '\r') + s.push(VALUE + reset + '\r') + s.end(),
      'API_TOKEN=' + red + '\r[REDACTED:secret-assignment]' + reset + '\r');
  });

  it('never lets a secret through with random splits and pauses', () => {
    const secrets = [...KNOWN.map((k) => k.value), FAKE.github, VALUE, URL_PASSWORD, BODY];
    const count = (text: string, part: string) => text.split(part).length;
    for (let seed = 1; seed <= 1500; seed++) {
      const r = random(seed * 7919);
      const text = Array.from({ length: 1 + r(20) }, () => PIECES[r(PIECES.length)]! + ['', ' ', '\n'][r(3)]).join('');
      const s = make();
      let out = '';
      for (let i = 0; i < text.length; ) {
        const n = 1 + r(60);
        out += s.push(text.slice(i, i + n)) + (r(4) === 0 ? s.idle() : '');
        i += n;
      }
      out += s.end();
      // Some pieces are not secrets next to each other; compare with what redacting everything at once would leave.
      for (const x of secrets) assert.ok(count(out, x) <= count(whole(text), x), `seed ${seed}`);
    }
  });

  it('passes on complete lines at once, and a waiting question after a pause', () => {
    const s = make();
    assert.equal(s.push('ready on port 3000\nConti'), 'ready on port 3000\n');
    assert.equal(s.push('nue? '), '');
    assert.equal(s.idle(), 'Continue? ');
    assert.equal(s.idle(), '');
    assert.equal(s.push('yes\n'), 'yes\n');
  });

  it('text that only mentions a BEGIN line does not hold back the output for good', () => {
    const s = make();
    assert.equal(s.push(`expected ${BEGIN}\nnow serving\n`) + s.idle(), `expected ${BEGIN}\nnow serving\n`);
    assert.equal(s.push(`${PEM} ${PEM}\n`), '[REDACTED:private-key] [REDACTED:private-key]\n');
  });

  it('never releases the body of a long, prefixed, paused or single-line key', () => {
    const body = (n: number) => Array.from({ length: n }, (_, i) => BODY + String(i).padStart(4, '0').repeat(10));
    const end = '-----END ' + 'PRIVATE KEY-----';
    const pgp = BEGIN.replace('PRIVATE KEY', 'PGP PRIVATE KEY BLOCK');
    const cases = [
      [BEGIN, ...body(5000), end].join('\n'),
      [pgp, 'Charset: UTF-8', 'Comment: x', '', ...body(260), end.replace('PRIVATE KEY', 'PGP PRIVATE KEY BLOCK')].join('\n'),
      ...['web-1 | ', '> ', '"', '    12\t'].map((p) => [BEGIN, ...body(60), end].map((l) => p + l).join('\n')),
      'f '.repeat(126_500) + [BEGIN, ...body(210), end].join('\\n'),
      'f '.repeat(126_500) + [BEGIN, ...body(5000), end].join('\\n'),
    ];
    for (const [c, text] of cases.entries()) {
      for (const step of [61, 4096, 70_000]) {
        const s = make();
        let out = '';
        for (let i = 0; i < text.length; i += step) {
          out += s.push(text.slice(i, i + step));
          if (i % 3 === 0) out += s.idle();
        }
        out += s.push('\nafter\n') + s.end();
        assert.ok(!out.includes(BODY), `case ${c}, step ${step}`);
        assert.match(out, /after\n$/);
      }
    }
  });

  it('keeps long lines intact around pauses and emoji, and waits for values after any amount of white space', () => {
    const text = 'ab 🎉'.repeat(120_000);
    for (const step of [4096, 8191, 60_001]) {
      const s = make();
      let out = '';
      for (let i = 0; i < text.length; i += step) out += s.push(text.slice(i, i + step)) + s.idle();
      out += s.end();
      assert.ok(out === text && Buffer.from(out).toString() === out, `step ${step}`);
    }
    for (const gap of [' '.repeat(5000) + '\n', '\n\n']) {
      const s = make();
      const out = s.push(`API_TOKEN:${gap}`) + s.push(`${VALUE}\n`) + s.end();
      assert.ok(!out.includes(VALUE));
    }
  });

  const feed = (text: string, step: number, pause = false) => {
    const s = make();
    let out = '';
    for (let i = 0; i < text.length; i += step) out += s.push(text.slice(i, i + step)) + (pause ? s.idle() : '');
    return { out, rest: s.end() };
  };
  const END = '-----END ' + 'PRIVATE KEY-----';

  it('recognises a key whatever comes between its BEGIN line and its body, and however short its lines are', () => {
    const bodies = [
      [...Array(8).fill('Comment: someone'), '', ...Array(4).fill(BODY)],
      [...Array(30).fill(''), ...Array(4).fill(BODY)],
      Array(40).fill(BODY.slice(0, 12)),
      [...Array(9).fill('web | Comment: someone'), ...Array(4).fill(`web | ${BODY}1`)],
    ];
    for (const [i, body] of bodies.entries()) {
      for (const step of [1, 25, 100_000]) {
        for (const pause of [false, true]) {
          const { out, rest } = feed([BEGIN, ...body, END, 'after', ''].join('\n'), step, pause);
          assert.ok(!(out + rest).includes(BODY.slice(0, 12)), `body ${i}, step ${step}, pause ${pause}`);
          assert.match(out, /after\n$/);
        }
      }
    }
  });

  it('recognises what follows a very long token, and very long passwords in URLs', () => {
    const token = 'sk-' + 'ant-' + 'a'.repeat(280_000);
    for (const [next, secret] of [[PEM, BODY], [`API_TOKEN: ${VALUE}`, VALUE], [`Basic ${Buffer.from('user:pa55word!').toString('base64')}`, 'dXNlcjpw']]) {
      for (const glue of [',', ';', ' ', '']) {
        if (!glue && secret !== BODY) continue; // without a separator the rest is part of the token
        for (const step of [7, 4096, 65_536]) {
          const { out, rest } = feed(`${token}${glue}${next}\nafter\n`, step);
          assert.ok(!(out + rest).includes(secret!), `${next!.slice(0, 12)}, glue "${glue}", step ${step}`);
          assert.match(out + rest, /after\n$/);
        }
      }
    }
    const basic = (n: number) => `Basic ${Buffer.from('bob:' + 'h7'.repeat(n)).toString('base64')}`;
    for (let size = 110_000; size < 114_000; size += 250) {
      for (const glue of ['" ', '\n', ',']) {
        const { out, rest } = feed(`${basic(size)}${glue}${basic(10_000)},\n`, 60_551);
        assert.ok(!(out + rest).includes('aDdoN2g3'), `two values, size ${size}, glue ${JSON.stringify(glue)}`);
      }
    }
    const password = 'Qk7'.repeat(7000);
    for (let pad = 0; pad < 24_000; pad += 1001) {
      const { out, rest } = feed(`${'w '.repeat(120_000 + pad / 2)}redis://u:${password}@h/0 end\n`, 4096);
      assert.ok(!(out + rest).includes('Qk7Qk7'), `pad ${pad}`);
    }
    const t = performance.now();
    feed(`${'eyJ.'.repeat(15_000)} `.repeat(17), 65_536);
    feed('"token"\n'.repeat(20_000), 8);
    assert.ok(performance.now() - t < 10_000, `took ${performance.now() - t} ms`);
  });

  it('does not split a broken-off key whose last line also begins the next key', () => {
    const s = make();
    let out = s.push(`${BEGIN}\n`) + s.idle();
    for (const c of `${BODY}\n${BODY}\n ${BODY}${PEM}\nafter\n`) out += s.push(c);
    assert.ok(!(out + s.end()).includes(BODY));
  });

  it('keeps showing ordinary output after a mention of a key, a key without an END line, or lines ending in a name', () => {
    const log = 'GET /api/v1/users 200\n'.repeat(20_000) + 'ERROR: build failed\n';
    const mention = feed(`rule: matches '${BEGIN}'\ncompiled src/components/Button\n${log}`, 1000);
    assert.match(mention.out, /ERROR: build failed\n$/);
    for (const lines of [5, 12_000]) {
      const broken = feed(`${BEGIN}\n${`${BODY}\n`.repeat(lines)}${log}`, 1000);
      assert.match(broken.out, /ERROR: build failed\n$/);
      assert.ok(!broken.out.includes(BODY));
    }
    const names = feed('12:00 refreshing token\n'.repeat(3000), 23);
    assert.equal(names.out.length, 2999 * 23);
    assert.equal(names.rest.length, 23);
  });

  it('never cuts a long secret on a long line, and keeps recognising the one after text it had to drop', () => {
    const payload = 'QkQ'.repeat(13_000);
    const jwt = `eyJ${'a'.repeat(20)}.eyJ${payload}.${'s'.repeat(43)}`;
    const key = [BEGIN, ...Array(10_200).fill(BODY), END].join('\\n');
    for (const step of [4096, 65_536]) {
      for (let pad = 0; pad < 40_000; pad += 3001) {
        const a = feed(`${'w '.repeat(112_000 + pad / 2)}${jwt} end\n`, step);
        assert.ok(!(a.out + a.rest).includes('QkQkQkQ'), `jwt, step ${step}, pad ${pad}`);
        assert.match(a.out, / end\n$/);
      }
      for (let pad = 0; pad < 60; pad += 3) {
        const b = feed(`${key} ${'x '.repeat(1500)}${' '.repeat(pad)}${FAKE.github} ${'y '.repeat(5000)}\n`, step);
        assert.ok(!/gh[p]_|QUJD/.test(b.out + b.rest) && !(b.out + b.rest).includes(FAKE.github.slice(-12)), `drop, step ${step}, pad ${pad}`);
      }
    }
  });

  it('handles very long lines in bounded memory and time', () => {
    const t = performance.now();
    const s = make();
    let out = '';
    const part = `{"k":"${'x'.repeat(5000)}","t":"${FAKE.custom}"},`;
    for (let i = 0; i < 400; i++) out += s.push(part);
    assert.ok(out.length > 1_000_000, 'releases text before the line ends');
    out += s.end();
    assert.equal(out, whole(part.repeat(400)));
    for (const junk of ['x'.repeat(3_000_000), 'sk-ant-' + 'a'.repeat(1_000_000), ' '.repeat(1_000_000), 'TOKEN='.repeat(200_000)]) {
      const j = make();
      let done = '';
      for (let i = 0; i < junk.length; i += 65536) done += j.push(junk.slice(i, i + 65536)) + j.idle();
      done += j.end();
      assert.ok(done.length > 0);
    }
    assert.ok(performance.now() - t < 20_000, `took ${performance.now() - t} ms`);
  });
});

describe('hushout exec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hushout-exec-'));
  writeFileSync(join(dir, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
  writeFileSync(join(dir, 'show.mjs'), "console.log(JSON.stringify(process.argv.slice(2)));");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  const run = (args: string[], opts = {}) => spawnSync(process.execPath, [CLI, 'exec', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30_000, ...opts });
  const js = (code: string) => ['--', process.execPath, '-e', code];

  it('redacts stdout and stderr and keeps the exit status', () => {
    const r = run(js(`const v=require('fs').readFileSync('.env','utf8');process.stdout.write('out '+v);process.stderr.write('err '+v);process.exitCode=7`));
    assert.equal(r.status, 7);
    assert.equal(r.stdout, 'out WEBHOOK_SECRET=[REDACTED:env:WEBHOOK_SECRET]\n');
    assert.match(r.stderr, /^err WEBHOOK_SECRET=\[REDACTED:env:WEBHOOK_SECRET\]\nhushout: redacted env:WEBHOOK_SECRET ×2\./);
  });

  it('changes nothing when there is nothing to redact, and passes stdin and arguments through', () => {
    const r = run(js(`process.stdin.pipe(process.stdout)`), { input: 'héllo\r\nno newline at end' });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'héllo\r\nno newline at end', '']);
    const odd = ['a b', '--help', '$HOME', '"q"', '*', 'x;y', ''];
    for (const sep of [['--'], []]) assert.deepEqual(JSON.parse(run([...sep, process.execPath, 'show.mjs', ...odd]).stdout), odd);
  });

  it('shows output while the command runs', async () => {
    const child = spawn(process.execPath, [CLI, 'exec', ...js(`console.log('first');setTimeout(()=>console.log('last'),4000)`)], { cwd: dir, env });
    const chunks: { at: number; text: string }[] = [];
    const t = performance.now();
    child.stdout.on('data', (c: Buffer) => chunks.push({ at: performance.now() - t, text: c.toString() }));
    await new Promise((done) => child.on('close', done));
    assert.deepEqual(chunks.map((c) => c.text), ['first\n', 'last\n']);
    assert.ok(chunks[1]!.at - chunks[0]!.at > 2000);
  });

  it('withholds the rest of a stream when redaction fails, and keeps reading so that the command can finish', async () => {
    const from = new PassThrough();
    const to = new PassThrough();
    const broken = { string: () => { throw new Error('boom'); } };
    const done = pump(from, to, new StreamRedactor(broken, []));
    from.write(`a ${FAKE.custom}\n`);
    from.write(`b ${FAKE.custom}\n`);
    from.end();
    await done;
    const out = String(to.read());
    assert.ok(!out.includes(FAKE.custom));
    assert.match(out, /withheld because redaction failed: boom/);
  });

  it('ends the command when nobody reads its output any more', async () => {
    const child = spawn(process.execPath, [CLI, 'exec', ...js(`process.stdout.on('error',()=>process.exit(9));setInterval(()=>console.log('x'.repeat(5000)),5)`)], { cwd: dir, env });
    child.stdout.once('data', () => child.stdout.destroy());
    const code = await Promise.race([new Promise((ok) => child.on('exit', ok)), new Promise((ok) => setTimeout(ok, 15_000, 'still running').unref())]);
    if (code === 'still running') child.kill('SIGKILL');
    assert.notEqual(code, 'still running');
  });

  it('warns when .env exists but cannot be read', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const locked = mkdtempSync(join(tmpdir(), 'hushout-locked-'));
    writeFileSync(join(locked, '.env'), 'X_SECRET=whatever-value\n');
    chmodSync(join(locked, '.env'), 0);
    const r = run(js('console.log(1)'), { cwd: locked });
    assert.equal(r.stdout, '1\n');
    assert.match(r.stderr, /warning: can't read .*\.env/);
  });

  it('a 5 MB output arrives complete', () => {
    const r = run(js(`const l='y'.repeat(99)+'\\n';for(let i=0;i<50;i++)process.stdout.write(l.repeat(1000))`), { maxBuffer: 2 ** 26 });
    assert.equal(r.stdout.length, 5_000_000);
  });

  it('runs nothing without a command, or when the command does not exist', () => {
    for (const args of [[], ['--'], ['--help'], ['-x', 'y']]) assert.equal(run(args).status, 2);
    const r = run(['--', 'no-such-command-hushout']);
    assert.equal(r.status, 127);
    assert.match(r.stderr, /command not found/);
  });

  it('reports a signal the way shells do and passes SIGTERM on', { skip: process.platform === 'win32' }, async () => {
    const child = spawn(process.execPath, [CLI, 'exec', ...js(`console.log('up');setInterval(()=>{},1000)`)], { cwd: dir, env });
    child.stdout.once('data', () => child.kill('SIGTERM'));
    assert.equal(await new Promise((done) => child.on('close', done)), 143);
  });

  it('finds Windows tools in PATH only, and refuses arguments cmd.exe would change', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'tool.cmd'), '@echo off\r\n');
    writeFileSync(join(dir, 'planted.cmd'), '@echo off\r\n');
    assert.deepEqual(windowsCommand('tool', ['run', 'a b'], { PATH: bin, SystemRoot: 'C:\\Win', ComSpec: 'cmd.exe' }), {
      file: 'C:\\Win\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', `""${join(bin, 'tool.cmd')}" "run" "a b""`],
      verbatim: true,
    });
    for (const bad of ['a&b', '%PATH%', 'x"y', 'a|b', '^', 'a\nb']) assert.throws(() => windowsCommand('tool', [bad], { PATH: bin }), /cmd\.exe/);
    assert.throws(() => windowsCommand('planted', [], { PATH: `.${process.platform === 'win32' ? ';' : ':'}${bin}` }), /not found/);
  });

  // Git Bash halved backslashes in what hushout passed on: an escaped \$(...) then ran (found by review, 2026-12-17). All synthetic.
  const tricky = ['\\\\server\\share', 'a\\\\\\\\b', 'x\\$(echo RAN)', 'q"uo"te', 'end\\', 'end\\\\', 'tr\\"ick', 'sp ace\\', '', "it's",
    '%PATH%', '*.txt', '{a,b}', '~', 'C:\\Users\\x y', '\\"', '@C:\\Windows\\win.ini', 'tab\there', 'line\nbreak', 'ünï ☃'];

  it('quotes arguments for MSYS and Cygwin programs by their rules, and leaves other programs alone', () => {
    const bin = join(dir, 'msys');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'tool.exe'), '');
    const r = windowsCommand('tool', ['a\\\\b', 'q"x', ''], { PATH: bin }, () => true);
    assert.deepEqual(r, { file: join(bin, 'tool.exe'), args: ['"a\\\\\\\\b" "q\\"x" ""'], verbatim: true, argv0: msysQuote(join(bin, 'tool.exe')) });
    assert.deepEqual(windowsCommand('tool', ['a\\\\b'], { PATH: bin }, () => false), { file: join(bin, 'tool.exe'), args: ['a\\\\b'], verbatim: false });
    assert.equal(isMsysProgram(join(bin, 'tool.exe')), false);
    // A program that only mentions the runtime is not one of them (Git's cygcheck.exe, gdb.exe).
    writeFileSync(join(bin, 'mentions.exe'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200), Buffer.from('msys-2.0.dll cygwin1.dll')]));
    assert.equal(isMsysProgram(join(bin, 'mentions.exe')), false);
  });

  it('refuses instead of passing on an argument Git Bash would cut short, or quoting it would read differently', () => {
    const bin = join(dir, 'msys');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'tool.exe'), '');
    const yes = () => true;
    assert.ok(windowsCommand('tool', ['a'.repeat(8000)], { PATH: bin }, yes).verbatim);
    assert.ok(windowsCommand('tool', ['\\'.repeat(4000)], { PATH: bin }, yes).verbatim);
    for (const n of [8186, 8187, 16000]) assert.throws(() => windowsCommand('tool', ['a'.repeat(n)], { PATH: bin }, yes), /cut it short/);
    for (const env of [{ MSYS: 'winsymlinks noglob' }, { CYGWIN: 'noglob' }, { msys: 'noglob' }, { MSYS: 'NOGLOB' }, { MSYS: 'Noglob' }]) {
      assert.throws(() => windowsCommand('tool', ['x'], { PATH: bin, ...env }, yes), /noglob/);
    }
    assert.ok(windowsCommand('tool', ['x'], { PATH: bin, MSYS: 'winsymlinks:nativestrict' }, yes).verbatim);
  });

  const gitBash = ['C:\\Program Files\\Git\\usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'].filter((p) => process.platform === 'win32' && existsSync(p));
  it('passes every argument to Git Bash exactly, as without hushout', { skip: gitBash.length === 0 && 'needs Git for Windows' }, () => {
    const show = 'for a; do printf "[%s]\\n" "$a"; done';
    const expected = tricky.map((a) => `[${a}]`).join('\n') + '\n';
    for (const bash of gitBash) {
      assert.ok(isMsysProgram(bash), bash);
      assert.ok(isMsysProgram('C:\\Program Files\\Git\\usr\\bin\\printf.exe'));
      const r = run(['--', bash, '-c', show, 'x', ...tricky]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, expected, bash);
      const subst = run(['--', bash, '-c', 'printf "%s" "x\\\\\\$(echo RAN)"']);
      assert.equal(subst.stdout, 'x\\$(echo RAN)', 'an escaped substitution must not run');
    }
  });

  it('passes arguments to ordinary Windows programs exactly', { skip: process.platform !== 'win32' }, () => {
    assert.ok(importedDlls(process.execPath).some((d) => /^kernel32\.dll$/i.test(d)), 'reads the import table');
    assert.equal(isMsysProgram(process.execPath), false);
    const r = run(['--', process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky.filter((a) => !a.includes('\n'))]);
    assert.deepEqual(JSON.parse(r.stdout), tricky.filter((a) => !a.includes('\n')));
  });

  it('runs a real .cmd tool on Windows', { skip: process.platform !== 'win32' }, () => {
    const r = run(['--', 'npm', '--version']);
    assert.match(r.stdout, /^\d+\.\d+/);
    assert.equal(r.status, 0);
  });
});
