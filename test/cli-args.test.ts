import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');

/** Run the CLI with a throwaway home directory, so a mistake can never touch the real ~/.claude. */
function run(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'hushout-cli-'));
  const cwd = mkdtempSync(join(tmpdir(), 'hushout-cli-cwd-'));
  const p = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  const touched = existsSync(join(home, '.claude')) || existsSync(join(cwd, '.claude'));
  return { ...p, touched };
}

describe('cli: settings-changing commands never act on bad arguments', () => {
  // Regression: `hushout install --help` used to install into ~/.claude/settings.json.
  for (const args of [['install', '--help'], ['install', '-h'], ['uninstall', '--help']]) {
    it(`\`hushout ${args.join(' ')}\` prints help and changes nothing`, () => {
      const r = run(args);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /Usage:/);
      assert.equal(r.touched, false);
    });
  }

  for (const [args, why] of [
    [['install', '--dry-run'], /unknown option "--dry-run"/],
    [['install', '--settings'], /--settings needs a value/],
    [['install', '--settings', '--project'], /--settings needs a value/],
    [['install', '--project', '--local'], /choose one of --project, --local/],
    [['install', 'extra'], /too many arguments/],
    [['install', '--wrap-secret-commands'], /was removed in 0\.5\.0/],
    [['uninstall', '--wrap-secret-commands'], /unknown option/],
  ] as const) {
    it(`rejects \`hushout ${args.join(' ')}\` without touching settings`, () => {
      const r = run([...args]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, why);
      assert.match(r.stderr, /Nothing was changed/);
      assert.equal(r.touched, false);
    });
  }

  it('still installs with valid options (into the throwaway home)', () => {
    const r = run(['install', '--user']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.touched, true);
  });

  it('scan accepts one directory; redact accepts --cwd', () => {
    assert.equal(run(['scan', tmpdir(), 'second']).status, 2);
    assert.notEqual(run(['redact', '--cwd']).status, 0);
  });
});

describe('install: hooks from a clone in any folder are recognised', () => {
  // Regression (reported in PR #22): a clone not named "hushout" installed hooks that doctor called "not installed"
  // and uninstall left behind.
  it('uninstall removes hooks whose cli.js lives in a folder without "hushout" in its path', async () => {
    const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
    const { install, uninstall, isHushoutCommand } = await import('../src/install.js');
    const clone = mkdtempSync(join(tmpdir(), 'my-fork-'));
    mkdirSync(join(clone, 'dist', 'src'), { recursive: true });
    writeFileSync(join(clone, 'package.json'), JSON.stringify({ name: 'hushout' }));
    const cli = join(clone, 'dist', 'src', 'cli.js').replace(/\\/g, '/');
    const cmd = `"${process.execPath.replace(/\\/g, '/')}" "${cli}" hook`;
    assert.ok(!cmd.includes('hushout'), 'precondition: the path must not mention hushout');
    assert.equal(isHushoutCommand(cmd), true);
    const settings = join(mkdtempSync(join(tmpdir(), 'hushout-set-')), 'settings.json');
    install(settings, cmd);
    assert.ok(uninstall(settings) >= 4);
    assert.ok(!readFileSync(settings, 'utf8').includes(cli));
  });

  it('does not claim other tools\' hooks', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { isHushoutCommand } = await import('../src/install.js');
    const other = mkdtempSync(join(tmpdir(), 'other-tool-'));
    mkdirSync(join(other, 'dist', 'src'), { recursive: true });
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other-tool' }));
    const cli = join(other, 'dist', 'src', 'cli.js').replace(/\\/g, '/');
    assert.equal(isHushoutCommand(`"node" "${cli}" hook`), false);
    assert.equal(isHushoutCommand('"node" "/missing/dist/src/cli.js" hook'), false);
    assert.equal(isHushoutCommand('prettier --write'), false);
  });
});
