import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addedMarkers, runHook } from '../src/hook.js';
import { install, uninstall } from '../src/install.js';
import { scanTranscripts } from '../src/scan.js';
import { collectKnownSecrets, looksSecret, parseDotenv } from '../src/secrets.js';
import { FAKE } from './fixtures.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'hushout-'));
const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');

describe('parseDotenv', () => {
  it('handles export, quotes and inline comments', () => {
    const parsed = parseDotenv('# c\nexport A=1\nB="two words" # x\nC=\'q\'\nD=plain # trailing\n\nbad line');
    assert.deepEqual(parsed, [
      { name: 'A', value: '1' },
      { name: 'B', value: 'two words' },
      { name: 'C', value: 'q' },
      { name: 'D', value: 'plain' },
    ]);
  });

  it('reads quoted values that span several lines (PEM keys)', () => {
    const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
    const end = '-----END ' + 'PRIVATE KEY-----';
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
    const parsed = parseDotenv(`PRIVATE_KEY="${begin}\n${body}\n${end}"\nNEXT=after`);
    assert.deepEqual(parsed, [
      { name: 'PRIVATE_KEY', value: `${begin}\n${body}\n${end}` },
      { name: 'NEXT', value: 'after' },
    ]);
  });

  it('handles CRLF in multi-line values and ignores an unterminated quote', () => {
    assert.deepEqual(parseDotenv('A="one\r\ntwo"\r\nB=b'), [
      { name: 'A', value: 'one\ntwo' },
      { name: 'B', value: 'b' },
    ]);
    // No closing quote anywhere: keep the old single-line behaviour rather than swallowing the file.
    assert.deepEqual(parseDotenv('A="unterminated\nB=b'), [
      { name: 'A', value: '"unterminated' },
      { name: 'B', value: 'b' },
    ]);
  });
});

describe('collectKnownSecrets (multi-line values)', () => {
  it('also knows each long line of a multi-line secret, so a single line in grep output is redacted', () => {
    const root = tmp();
    const line1 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw';
    const line2 = 'ggSjAgEAAoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4';
    writeFileSync(join(root, '.env'), `SERVICE_PRIVATE_KEY="${line1}\n${line2}\nab"\n`);
    const values = collectKnownSecrets({ cwd: root, home: root, env: {} }).map((k) => k.value);
    assert.ok(values.includes(`${line1}\n${line2}\nab`));
    assert.ok(values.includes(line1));
    assert.ok(values.includes(line2));
    assert.ok(!values.includes('ab'), 'short lines are not used on their own');
  });
});

describe('looksSecret', () => {
  it('accepts secret-named values', () => assert.ok(looksSecret('STRIPE_WEBHOOK_SECRET', 'wh' + 'sec_abc12345')));
  it('rejects public-named values', () => assert.ok(!looksSecret('SUPABASE_PUBLISHABLE_KEY', 'sb' + '_publishable_xyz123')));
  it('rejects paths even with secret names', () =>
    assert.ok(!looksSecret('GOOGLE_APPLICATION_CREDENTIALS', '/home/me/key.json')));
  it('rejects PWD and XAUTHORITY-style names', () => {
    assert.ok(!looksSecret('PWD', '/home/me/project'));
    assert.ok(!looksSecret('XAUTHORITY', '/run/user/1000/Xauthority'));
  });
  it('rejects common config values', () => {
    for (const [k, v] of [['NODE_ENV', 'production'], ['PORT', '30000000'], ['APP_URL', 'https://example.com']]) {
      assert.ok(!looksSecret(k!, v!), `${k}=${v}`);
    }
  });
  it('accepts high-entropy values from files but not from env', () => {
    assert.ok(looksSecret('SOMETHING', 'q8Z3vT1mX9pL2kR7wN4bY6cH'));
    assert.ok(!looksSecret('SOMETHING', 'q8Z3vT1mX9pL2kR7wN4bY6cH', false));
  });
});

describe('collectKnownSecrets', () => {
  it('reads .env files from cwd and parents, skips templates, uses env by name only', () => {
    const root = tmp();
    const sub = join(root, 'app', 'src');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(root, '.env'), `PARENT_TOKEN=${FAKE.custom}\nNODE_ENV=production\n`);
    writeFileSync(join(root, 'app', '.env.local'), `DB_PASSWORD=${FAKE.dbPassword}\n`);
    writeFileSync(join(root, 'app', '.env.example'), 'EXAMPLE_SECRET=should-not-be-read-123\n');
    const known = collectKnownSecrets({
      cwd: sub,
      home: root,
      env: { MY_API_KEY: 'envsecret12345', PATH: '/usr/bin:/bin:/usr/local/sbin:/opt/x' },
    });
    const names = known.map((k) => k.name).sort();
    assert.deepEqual(names, ['DB_PASSWORD', 'MY_API_KEY', 'PARENT_TOKEN']);
  });
});

describe('runHook', () => {
  const env = { HOME: '/nonexistent' };
  it('returns updatedToolOutput with the same shape when secrets are present', () => {
    const cwd = tmp();
    writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
    const tool_response = { stdout: `secret is ${FAKE.custom}`, stderr: '', interrupted: false, isImage: false };
    const { output } = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response, cwd }, env, cwd);
    const hso = (output as any).hookSpecificOutput;
    assert.equal(hso.hookEventName, 'PostToolUse');
    assert.equal(hso.updatedToolOutput.stdout, 'secret is [REDACTED:env:WEBHOOK_SECRET]');
    assert.equal(hso.updatedToolOutput.isImage, false);
    assert.match(hso.additionalContext, /WEBHOOK_SECRET/);
    assert.ok(!JSON.stringify(output).includes(FAKE.custom));
  });

  it('prints nothing when there is nothing to redact', () => {
    const cwd = tmp();
    const r = runHook({ hook_event_name: 'PostToolUse', tool_response: { stdout: 'hello' }, cwd }, env, cwd);
    assert.equal(r.output, undefined);
  });

  it('ignores other events', () => {
    const r = runHook({ hook_event_name: 'PreToolUse', tool_response: FAKE.github }, env);
    assert.equal(r.output, undefined);
  });
});

describe('cli hook (end to end over stdin)', () => {
  it('redacts a Bash output event', () => {
    const cwd = tmp();
    const input = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      cwd,
      tool_response: { stdout: `export GH=${FAKE.github}`, stderr: '', interrupted: false, isImage: false },
    });
    const p = spawnSync(process.execPath, [CLI, 'hook'], { input, encoding: 'utf8', env: { ...process.env, HOME: cwd, USERPROFILE: cwd } });
    assert.equal(p.status, 0, p.stderr);
    const out = JSON.parse(p.stdout);
    assert.equal(out.hookSpecificOutput.updatedToolOutput.stdout, 'export GH=[REDACTED:github-token]');
  });

  it('exits 0 with no stdout on clean output', () => {
    const p = spawnSync(process.execPath, [CLI, 'hook'], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: 'ok', cwd: tmp() }),
      encoding: 'utf8',
    });
    assert.equal(p.status, 0);
    assert.equal(p.stdout, '');
  });

  it('redact command filters stdin', () => {
    const p = spawnSync(process.execPath, [CLI, 'redact', '--cwd', tmp()], { input: `x ${FAKE.stripe} y`, encoding: 'utf8' });
    assert.equal(p.stdout, 'x [REDACTED:stripe-key] y');
  });
});

describe('install / uninstall', () => {
  it('is idempotent and preserves other settings and hooks', () => {
    const dir = tmp();
    const path = join(dir, 'settings.json');
    const other = { type: 'command', command: 'echo other' };
    writeFileSync(path, JSON.stringify({ model: 'x', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [other] }] } }));
    assert.equal(install(path, '"node" "/x/hushout/dist/src/cli.js" hook'), 'installed');
    assert.equal(install(path, '"node" "/y/hushout/dist/src/cli.js" hook'), 'updated');
    const s = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(s.model, 'x');
    const cmds = s.hooks.PostToolUse.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    assert.deepEqual(cmds, ['echo other', '"node" "/y/hushout/dist/src/cli.js" hook']);
    assert.ok(readFileSync(`${path}.hushout-backup`, 'utf8').includes('echo other'));

    assert.equal(s.hooks.PostToolUseFailure.length, 1);
    assert.deepEqual(s.hooks.PreToolUse, [
      { matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: '"node" "/y/hushout/dist/src/cli.js" hook', timeout: 10 }] },
    ]);
    assert.equal(uninstall(path), 4);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(after.hooks.PostToolUse, [{ matcher: 'Bash', hooks: [other] }]);
  });

  it('keeps unrelated Bash permission hooks whose command mentions hushout', () => {
    const path = join(tmp(), 'settings.json');
    const hooks = ['node "./hushout-lab/deny.js" hook', 'guard hook --project hushout', 'guard hook && hushout hook']
      .map((command) => ({ type: 'command', command }));
    const group = { matcher: 'Bash', hooks };
    const original = { hooks: { PreToolUse: [group] }, permissions: { deny: ['Bash(example)'] } };
    writeFileSync(path, JSON.stringify(original));
    assert.equal(uninstall(path), 0);
    assert.equal(install(path, 'hushout hook'), 'installed');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).hooks.PreToolUse[0], group);
    assert.equal(uninstall(path), 4);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), original);
  });

  it('creates settings when missing and cleans up fully on uninstall', () => {
    const path = join(tmp(), '.claude', 'settings.json');
    install(path, 'hushout hook');
    uninstall(path);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  });

  it('refuses to modify invalid JSON', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, '{ not json');
    assert.throws(() => install(path, 'hushout hook'), /not valid JSON/);
    assert.equal(readFileSync(path, 'utf8'), '{ not json');
  });
});

describe('scanTranscripts', () => {
  it('counts secrets per file without returning values', () => {
    const root = tmp();
    mkdirSync(join(root, 'proj'));
    writeFileSync(join(root, 'proj', 'a.jsonl'), JSON.stringify({ content: `key ${FAKE.anthropic}` }) + '\n');
    writeFileSync(join(root, 'proj', 'b.jsonl'), JSON.stringify({ content: 'clean' }) + '\n');
    const reports = scanTranscripts(root, []);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]!.hits.get('anthropic-key'), 1);
    assert.ok(!JSON.stringify([...reports[0]!.hits]).includes(FAKE.anthropic));
  });
});

describe('PostToolUseFailure', () => {
  it('warns (cannot replace) when a failed tool exposed a secret', () => {
    const cwd = tmp();
    writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
    const { output } = runHook(
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: `Exit code 3\nWEBHOOK_SECRET=${FAKE.custom}`, cwd },
      {},
      cwd,
    );
    const hso = (output as any).hookSpecificOutput;
    assert.equal(hso.hookEventName, 'PostToolUseFailure');
    assert.equal(hso.updatedToolOutput, undefined);
    assert.match(hso.additionalContext, /could NOT be redacted/);
    assert.match(hso.additionalContext, /env:WEBHOOK_SECRET/);
    assert.ok(!JSON.stringify(output).includes(FAKE.custom));
  });

  it('stays silent when the failure contains no secrets', () => {
    const cwd = tmp();
    const r = runHook({ hook_event_name: 'PostToolUseFailure', error: 'Exit code 1\nnot found', cwd }, {}, cwd);
    assert.equal(r.output, undefined);
  });
});

describe('failure handling', () => {
  it('fails closed: withholds output (same shape) if redaction throws', () => {
    // A non-string cwd makes path resolution throw inside the redaction step.
    const resp = { stdout: 'anything', stderr: '', interrupted: false, isImage: false };
    const { output } = runHook({ hook_event_name: 'PostToolUse', tool_response: resp, cwd: 123 as unknown as string }, {});
    const out = (output as any).hookSpecificOutput.updatedToolOutput;
    assert.match(out.stdout, /^\[hushout: output withheld/);
    assert.equal(out.interrupted, false);
    assert.equal(out.isImage, false);
  });

  it('withholds secret keys as well as values on a redaction error', () => {
    const tool_response = { stdout: FAKE.custom, content: [{ [FAKE.custom]: true }] };
    const { output } = runHook({ hook_event_name: 'PostToolUse', tool_response, cwd: 123 as unknown as string }, {});
    const out = (output as any).hookSpecificOutput.updatedToolOutput;
    assert.match(out.stdout, /^\[hushout: output withheld/);
    assert.deepEqual(out.content, [{ '[REDACTED:withheld]': true }]);
  });

  it('fails open only when HUSHOUT_FAIL_OPEN=1', () => {
    const r = runHook({ hook_event_name: 'PostToolUse', tool_response: 'x', cwd: 123 as unknown as string }, { HUSHOUT_FAIL_OPEN: '1' });
    assert.equal(r.output, undefined);
  });

  it('warns on invalid hook JSON (status 1, so the agent shows it) and prints nothing to stdout', () => {
    const p = spawnSync(process.execPath, [CLI, 'hook'], { input: '{not json', encoding: 'utf8' });
    assert.equal(p.status, 1);
    assert.equal(p.stdout, '');
  });
});

describe('performance / ReDoS resistance', () => {
  const adversarial: [string, string][] = [
    ['long token run', 'API_KEY=' + 'a'.repeat(300_000)],
    ['many assignments', 'SECRET_TOKEN=abc '.repeat(30_000)],
    ['unterminated private key blocks', ('-----BEGIN ' + 'PRIVATE KEY-----\n' + 'A'.repeat(60) + '\n').repeat(3_000)],
    ['url-like without @', ('postgres://user:' + 'p'.repeat(50) + ' ').repeat(10_000)],
    ['jwt-like fragments', ('eyJ' + 'a'.repeat(20) + '.eyJ' + 'b'.repeat(20) + '. ').repeat(20_000)],
    ['word boundary soup', 'a_'.repeat(200_000)],
  ];
  for (const [name, input] of adversarial) {
    it(`handles ${name} (${(input.length / 1e6).toFixed(1)} MB) in under 2 s`, () => {
      const r = runHook({ hook_event_name: 'PostToolUse', tool_response: { stdout: input }, cwd: tmp() }, {}, tmp());
      void r;
      const t = performance.now();
      runHook({ hook_event_name: 'PostToolUse', tool_response: { stdout: input }, cwd: tmp() }, {}, tmp());
      const ms = performance.now() - t;
      assert.ok(ms < 2000, `${name} took ${ms.toFixed(0)} ms`);
    });
  }
});

describe('PreToolUse write guard', () => {
  const M = '[REDACTED:env:STRIPE_SECRET_KEY]';
  const guard = (tool_name: string, tool_input: object, cwd?: string) =>
    runHook({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }, {}).output as any;

  it('asks before a Write that would put markers into a file', () => {
    const out = guard('Write', { file_path: 'x.env', content: `STRIPE_SECRET_KEY=${M}\n` }, tmp());
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /1 \[REDACTED/);
  });

  it('allows a Write that keeps markers already in the file (docs, tests)', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'README.md'), `Output looks like ${M}.\n`);
    assert.equal(guard('Write', { file_path: 'README.md', content: `Output looks like ${M}. More text.\n` }, dir), undefined);
    assert.equal(guard('Write', { file_path: join(dir, 'README.md'), content: `x ${M} y\n` }), undefined);
  });

  it('counts Edit and MultiEdit changes, not the whole file', () => {
    assert.equal(addedMarkers('Edit', { old_string: `a=${M}`, new_string: `a=${M}\nb=2` }), 0);
    assert.equal(addedMarkers('Edit', { old_string: 'a=1', new_string: `a=${M}` }), 1);
    assert.equal(addedMarkers('MultiEdit', { edits: [{ old_string: 'x', new_string: M }, { old_string: M, new_string: 'y' }] }), 0);
    assert.equal(addedMarkers('NotebookEdit', { new_source: `key = "${M}"` }), 1);
    assert.equal(addedMarkers('Bash', { command: `echo ${M}` }), 0);
    assert.equal(addedMarkers('Write', 'not an object'), 0);
  });

  it('says nothing for ordinary writes', () => {
    assert.equal(guard('Write', { file_path: 'a.ts', content: 'export const x = 1;\n' }, tmp()), undefined);
    assert.equal(guard('Edit', { old_string: 'a', new_string: 'b' }), undefined);
  });
});

describe('install backups', () => {
  it('backs up only the original settings, never a file hushout already changed', () => {
    const dir = tmp();
    const fresh = join(dir, 'fresh.json');
    install(fresh, 'hushout hook');
    uninstall(fresh);
    assert.ok(!existsSync(`${fresh}.hushout-backup`), 'no backup for a file hushout created');

    const own = join(dir, 'own.json');
    writeFileSync(own, '{"model":"mine"}');
    install(own, 'hushout hook');
    install(own, 'hushout hook'); // update
    uninstall(own);
    assert.equal(readFileSync(`${own}.hushout-backup`, 'utf8'), '{"model":"mine"}');
  });
});
