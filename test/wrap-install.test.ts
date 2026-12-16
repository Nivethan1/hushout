import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../src/doctor.js';
import { runHook } from '../src/hook.js';
import { install, uninstall } from '../src/install.js';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'hushout-wrap-'));
const CMD = '"node" "/x/hushout/dist/src/cli.js" hook';
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

/** Settings as `hushout install --wrap-secret-commands` left them in 0.3.0 to 0.4.1, next to the user's own values. */
function oldInstall(p: string) {
  install(p, CMD);
  const s = read(p);
  s.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: CMD, timeout: 10 }] });
  s.env = { MY_VAR: 'x', HUSHOUT_WRAP_SECRET_COMMANDS: '1' };
  writeFileSync(p, JSON.stringify(s));
}

describe('the removed --wrap-secret-commands option', () => {
  it('the hook never rewrites a command, even with the old setting on: a rewrite can defeat deny rules', () => {
    for (const command of ['cat .env; exit 3', 'cat .env', 'printenv']) {
      const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: tmp() };
      assert.equal(runHook(event, { HUSHOUT_WRAP_SECRET_COMMANDS: '1' }).output, undefined, command);
    }
  });

  it('a default install adds no Bash hook and no setting', () => {
    const p = join(tmp(), 'settings.json');
    install(p, CMD);
    const s = read(p);
    assert.ok(!s.hooks.PreToolUse.some((g: { matcher: string }) => g.matcher.split('|').includes('Bash')));
    assert.equal(s.env, undefined);
  });

  it('install and uninstall clean up what an older version left, and keep other env values', () => {
    const p = join(tmp(), 'settings.json');
    oldInstall(p);
    install(p, CMD);
    assert.deepEqual(read(p).env, { MY_VAR: 'x' });
    assert.equal(read(p).hooks.PreToolUse.length, 1);

    oldInstall(p);
    assert.equal(uninstall(p), 5);
    assert.deepEqual(read(p), { env: { MY_VAR: 'x' } });
  });

  it('doctor says the old setting no longer protects anything, until install cleans it up', () => {
    const home = tmp();
    const user = join(home, '.claude', 'settings.json');
    install(user, CMD);
    const warned = () =>
      runDoctor({ cwd: tmp(), home, env: {}, cli: CLI }).some((c) => c.level === 'warn' && /was removed in 0\.5\.0.*NOT redacted/.test(c.message));
    assert.equal(warned(), false);
    oldInstall(user);
    assert.equal(warned(), true);
    install(user, CMD);
    assert.equal(warned(), false);
  });
});
