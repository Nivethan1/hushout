import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../src/agents/registry.js';
import { agentHookCommand, hooksFile } from '../src/agents/setup.js';
import { claudeHookCommand } from '../src/install.js';
import { FAKE } from './fixtures.js';

const CLI = resolve(fileURLToPath(import.meta.url), '../../src/cli.js');

/** An isolated home and project; nothing here can reach the real configuration. */
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'hushout-home-'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of ['CODEX_HOME', 'COPILOT_HOME', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME']) delete env[k];
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
  return { home, cwd, env, cli };
}

for (const adapter of AGENTS) {
  const name = adapter.agent;
  describe(`install --agent ${name}`, () => {
    for (const scope of ['user', 'project'] as const) {
      it(`${scope}: installs once, doctor passes, uninstall removes it`, () => {
        const s = sandbox();
        const file = hooksFile(adapter, scope, { home: s.home, env: {}, cwd: s.cwd });
        const first = s.cli('install', '--agent', name, `--${scope}`);
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /EXPERIMENTAL/);
        const text = readFileSync(file, 'utf8');
        if (adapter.setup.format !== 'opencode') {
          for (const event of Object.keys(adapter.setup.events)) assert.ok(JSON.parse(text).hooks[event], event);
          assert.match(text, new RegExp(`hook --agent ${name}`));
        }

        assert.match(s.cli('install', '--agent', name, `--${scope}`).stdout, /updated/);
        assert.equal(readFileSync(file, 'utf8'), text, 'installing twice changes nothing');

        const doctor = s.cli('doctor', '--agent', name);
        assert.equal(doctor.status, 0, doctor.stdout);
        assert.match(doctor.stdout, /self-test: a fake GitHub token was redacted/);
        assert.match(doctor.stdout, /experimental/);

        assert.equal(s.cli('uninstall', '--agent', name, `--${scope}`).status, 0);
        assert.ok(!existsSync(file) || !readFileSync(file, 'utf8').includes('hushout'));
        assert.equal(s.cli('doctor', '--agent', name).status, 1);
      });
    }

    it('never touches Claude Code settings', () => {
      const s = sandbox();
      s.cli('install', '--agent', name);
      s.cli('install', '--agent', name, '--project');
      assert.ok(!existsSync(join(s.home, '.claude')) && !existsSync(join(s.cwd, '.claude')));
    });

    it('rejects Claude-only options without changing anything', () => {
      const s = sandbox();
      for (const extra of [['--local'], ['--settings', 'x.json'], ['--wrap-secret-commands'], ['--command', 'x hook']]) {
        assert.equal(s.cli('install', '--agent', name, ...extra).status, 2);
      }
      assert.deepEqual(readdirSync(s.home), ['project']);
    });

    it('doctor fails when the registered command is not the current one', () => {
      const s = sandbox();
      const file = hooksFile(adapter, 'user', { home: s.home, env: {}, cwd: s.cwd });
      s.cli('install', '--agent', name);
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll(dirname(CLI).replace(/\\/g, '/'), '/gone/hushout'));
      const d = s.cli('doctor', '--agent', name);
      assert.equal(d.status, 1);
      assert.match(d.stdout, /not the (one|plugin) this hushout writes/);
    });
  });
}

describe('install --agent codex with an existing hooks.json', () => {
  it('keeps the user’s hooks and refuses invalid JSON', () => {
    const s = sandbox();
    const file = join(s.home, '.codex', 'hooks.json');
    mkdirSync(dirname(file));
    const mine = { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
    writeFileSync(file, JSON.stringify(mine));
    s.cli('install', '--agent', 'codex');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hooks.PostToolUse.length, 2);
    s.cli('uninstall', '--agent', 'codex');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), mine);

    writeFileSync(file, '{broken');
    assert.equal(s.cli('install', '--agent', 'codex').status, 1);
    assert.equal(readFileSync(file, 'utf8'), '{broken');
  });

  it('honours CODEX_HOME', () => {
    const s = sandbox();
    s.env['CODEX_HOME'] = join(s.home, 'cx');
    s.cli('install', '--agent', 'codex');
    assert.ok(existsSync(join(s.home, 'cx', 'hooks.json')));
    assert.ok(!existsSync(join(s.home, '.codex')));
  });
});

describe('agent option and hook command', () => {
  it('an unknown agent is an error and changes nothing', () => {
    const s = sandbox();
    for (const cmd of ['install', 'uninstall', 'doctor']) assert.equal(s.cli(cmd, '--agent', 'nope').status, 2);
    assert.deepEqual(readdirSync(s.home), ['project']);
  });
  it('uses absolute paths, in PowerShell form on Windows', () => {
    const win = agentHookCommand('codex', 'C:\\a b\\cli.js', undefined, 'C:\\n m\\node.exe', 'win32');
    assert.equal(win, '& "C:/n m/node.exe" "C:/a b/cli.js" hook --agent codex');
    assert.equal(agentHookCommand('copilot', '/a b/cli.js', 'preToolUse', '/n/node', 'linux'), '"/n/node" "/a b/cli.js" hook --agent copilot --event preToolUse');
  });
  it('refuses paths that could break out of the quotes', () => {
    assert.throws(() => agentHookCommand('codex', '/a"; rm x/cli.js', undefined, '/n/node', 'linux'), /metacharacters/);
    assert.throws(() => agentHookCommand('codex', '/a/cli.js', undefined, '/n$(x)/node', 'linux'), /metacharacters/);
  });
});

describe('hooks the user added to Copilot’s hushout.json', () => {
  it('survive a reinstall and an uninstall', () => {
    const s = sandbox();
    const file = join(s.home, '.copilot', 'hooks', 'hushout.json');
    s.cli('install', '--agent', 'copilot');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const mine = { type: 'command', command: 'echo mine' };
    config.hooks.postToolUse.push(mine);
    config.hooks.sessionStart = [mine];
    writeFileSync(file, JSON.stringify(config));
    s.cli('install', '--agent', 'copilot');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hooks.postToolUse.length, 2);
    s.cli('uninstall', '--agent', 'copilot');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).hooks, { postToolUse: [mine], sessionStart: [mine] });
  });
});

describe('files that are not hushout’s', () => {
  for (const [name, file] of [['copilot', '.copilot/hooks/hushout.json'], ['opencode', '.config/opencode/plugins/hushout.js']] as const) {
    it(`${name}: install and uninstall leave a foreign ${file} alone`, () => {
      const s = sandbox();
      const path = join(s.home, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{"hooks":{}}');
      assert.equal(s.cli('install', '--agent', name).status, 1);
      s.cli('uninstall', '--agent', name);
      assert.equal(readFileSync(path, 'utf8'), '{"hooks":{}}');
    });
  }
});

describe('the command hushout writes into .claude/settings.json', () => {
  const cli = 'C:\\x\\dist\\src\\cli.js';
  const dir = mkdtempSync(join(tmpdir(), 'hushout cmd '));
  const node = join(dir, 'node.exe');
  writeFileSync(node, '');

  it('never starts with a quote on Windows when that can be avoided, because PowerShell would not run it', () => {
    assert.equal(claudeHookCommand(cli, 'D:\\node\\node.exe', 'win32', {}), 'D:/node/node.exe "C:/x/dist/src/cli.js" hook');
    assert.equal(claudeHookCommand(cli, node, 'win32', { PATH: dir }), 'node "C:/x/dist/src/cli.js" hook');
  });

  it('keeps the absolute path if PATH finds another Node, and everywhere else', () => {
    const quoted = `"${node.replace(/\\/g, '/')}" "C:/x/dist/src/cli.js" hook`;
    const other = mkdtempSync(join(tmpdir(), 'hushout-node-'));
    writeFileSync(join(other, 'node.exe'), '');
    assert.equal(claudeHookCommand(cli, node, 'win32', { PATH: other + delimiter + dir }), quoted);
    assert.equal(claudeHookCommand(cli, node, 'win32', {}), quoted);
    assert.equal(claudeHookCommand('/a/cli.js', '/usr/bin/node', 'linux', {}), '"/usr/bin/node" "/a/cli.js" hook');
    assert.throws(() => claudeHookCommand('/a$b/cli.js', '/usr/bin/node', 'linux', {}), /metacharacters/);
  });

  it('runs in every shell an agent uses here', () => {
    const command = claudeHookCommand(CLI);
    const shells: [string, string[]][] =
      process.platform === 'win32' ? [['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]] : [['/bin/sh', ['-c', command]]];
    const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: { stdout: FAKE.github } });
    for (const [shell, args] of shells) {
      const r = spawnSync(shell, args, { input, encoding: 'utf8' });
      assert.match(r.stdout, /\[REDACTED:github-token\]/, r.stderr);
    }
  });
});
