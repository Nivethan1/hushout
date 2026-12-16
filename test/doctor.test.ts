import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../src/doctor.js';
import { install } from '../src/install.js';
import { FAKE } from './fixtures.js';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'hushout-doctor-'));
const levelOf = (checks: { level: string; message: string }[], re: RegExp) => checks.find((c) => re.test(c.message))?.level;

describe('doctor', () => {
  it('reports a missing installation but still self-tests the hook', () => {
    const home = tmp();
    const checks = runDoctor({ cwd: tmp(), home, env: {}, cli: CLI });
    assert.equal(levelOf(checks, /not installed/), 'fail');
    assert.equal(levelOf(checks, /self-test/), 'ok');
  });

  it('accepts a current `hushout install` and names known secrets without their values', () => {
    const home = tmp();
    const cwd = tmp();
    install(join(home, '.claude', 'settings.json'), `"${process.execPath.replace(/\\/g, '/')}" "${CLI.replace(/\\/g, '/')}" hook`);
    writeFileSync(join(cwd, '.env'), `WEBHOOK_SECRET=${FAKE.custom}\n`);
    const checks = runDoctor({ cwd, home, env: {}, cli: CLI });
    assert.equal(levelOf(checks, /hooks installed/), 'ok');
    assert.ok(!checks.some((c) => c.level === 'fail'), JSON.stringify(checks));
    const known = checks.find((c) => /known by exact match/.test(c.message))!;
    assert.match(known.message, /WEBHOOK_SECRET/);
    assert.ok(!JSON.stringify(checks).includes(FAKE.custom));
  });

  it('flags stale paths, missing events and disableAllHooks', () => {
    const home = tmp();
    mkdirSync(join(home, '.claude'));
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        disableAllHooks: true,
        hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '"/gone/node" "/gone/hushout/dist/src/cli.js" hook' }] }] },
      }),
    );
    const checks = runDoctor({ cwd: tmp(), home, env: {}, cli: CLI });
    assert.equal(levelOf(checks, /disableAllHooks/), 'fail');
    assert.equal(levelOf(checks, /no longer exists/), 'fail');
    assert.equal(levelOf(checks, /missing PostToolUseFailure, PreToolUse/), 'warn');
  });

  it('recognises the enabled plugin', () => {
    const home = tmp();
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hushout@hushout': true } }));
    assert.equal(levelOf(runDoctor({ cwd: tmp(), home, env: {}, cli: CLI }), /plugin enabled/), 'ok');
  });
});

describe('doctor: plugin installs', () => {
  const REPO = resolve(CLI, '../../..'); // dist/src/cli.js lives in <installPath>/dist/src
  const setup = (installPath: string, cwd: string) => {
    const home = tmp();
    mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hushout@hushout': true } }));
    writeFileSync(
      join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'hushout@hushout': [{ scope: 'local', installPath, projectPath: cwd }, { scope: 'local', installPath: '/elsewhere', projectPath: '/other/project' }] } }),
    );
    return home;
  };

  it("self-tests the plugin's own copy with node from PATH", () => {
    const cwd = tmp();
    const checks = runDoctor({ cwd, home: setup(REPO, cwd), env: {}, cli: CLI });
    assert.equal(levelOf(checks, /plugin self-test/), 'ok', JSON.stringify(checks));
    assert.equal(checks.filter((c) => /plugin self-test|plugin files missing/.test(c.message)).length, 1); // other project ignored
  });

  it('fails when the plugin files are missing', () => {
    const cwd = tmp();
    assert.equal(levelOf(runDoctor({ cwd, home: setup(join(tmp(), 'gone'), cwd), env: {}, cli: CLI }), /plugin files missing/), 'fail');
  });

  it('warns when the plugin is enabled but its files cannot be located', () => {
    const home = tmp();
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hushout@hushout': true } }));
    assert.equal(levelOf(runDoctor({ cwd: tmp(), home, env: {}, cli: CLI }), /could not be located/), 'warn');
  });
});

describe('doctor: plugin enabled/disabled precedence (user < project < local)', () => {
  const setup = (user?: boolean, local?: boolean) => {
    const home = tmp();
    const cwd = tmp();
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(cwd, '.claude'));
    if (user !== undefined) writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hushout@hushout': user } }));
    if (local !== undefined) writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'hushout@hushout': local } }));
    return runDoctor({ cwd, home, env: {}, cli: CLI });
  };

  it('fails when enabled for the user but disabled in this project (the hook does not run there)', () => {
    const checks = setup(true, false);
    assert.equal(levelOf(checks, /installed but disabled/), 'fail', JSON.stringify(checks));
    assert.equal(levelOf(checks, /plugin enabled/), undefined);
  });

  it('says "installed but disabled", not "not installed", when disabled everywhere', () => {
    const checks = setup(false);
    assert.equal(levelOf(checks, /installed but disabled/), 'fail');
    assert.equal(levelOf(checks, /not installed/), undefined);
  });

  it('is enabled when this project re-enables a plugin disabled for the user, and says what it overrides', () => {
    const checks = setup(false, true);
    assert.equal(levelOf(checks, /plugin enabled \(overrides /), 'ok', JSON.stringify(checks));
  });
});

describe('doctor: effective settings', () => {
  const settingsLine = (home: string, cwd: string, env: Record<string, string> = {}) =>
    runDoctor({ cwd, home, env, cli: CLI }).find((c) => c.message.startsWith('settings:'))!.message;

  it('shows the defaults', () => {
    assert.match(settingsLine(tmp(), tmp()), /prompt scanning = block \(default\); if redaction errors = withhold/);
  });

  it('the most specific settings file wins, then the environment', () => {
    const home = tmp();
    const cwd = tmp();
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { HUSHOUT_PROMPT_SCAN: 'off' } }));
    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ env: { HUSHOUT_PROMPT_SCAN: 'warn' } }));
    assert.match(settingsLine(home, cwd, { HUSHOUT_PROMPT_SCAN: 'off', HUSHOUT_FAIL_OPEN: '1' }), /prompt scanning = warn;.*HUSHOUT_FAIL_OPEN=1/);
  });
});
