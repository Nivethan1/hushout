/**
 * `hushout doctor`: checks that hushout is installed and working, without printing any secret value.
 *
 * - Finds hushout in Claude Code settings (user, project, local) as hooks or as the enabled plugin.
 * - For hooks written by `hushout install`, checks that the node and cli paths still exist
 *   (a stale path after a Node upgrade makes the hook fail, and a failing hook lets output through).
 * - Warns when `disableAllHooks` is set.
 * - Runs the real hook entry point as a child process with a fake token and checks that it comes back redacted.
 * - Lists the names (never values) of the secret values hushout knows in this directory.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { EVENTS, isHushoutCommand, isOurLauncher, MARKER, PREFIX_ENV, WRAP_ENV } from './install.js';
import { promptScanMode } from './prompt.js';
import { collectKnownSecrets } from './secrets.js';

export type Level = 'ok' | 'warn' | 'fail';
export interface Check {
  level: Level;
  message: string;
}

export interface DoctorOptions {
  cwd: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Absolute path of the hushout cli.js to self-test. */
  cli: string;
}

interface Found {
  file: string;
  events: Set<string>;
  commands: string[];
  /** enabledPlugins value for hushout in this file: true, false, or undefined when the file doesn't mention it. */
  plugin: boolean | undefined;
  hooksDisabled: boolean;
  /** Experimental Bash wrapping: the setting, and a hushout hook in a PreToolUse group that matches Bash. */
  wrapEnv: boolean;
  wrapHook: boolean;
  /** The file's `env` block (Claude Code passes it to hooks). */
  env: Record<string, unknown>;
}

function readSettings(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inspect(file: string): Found | undefined {
  if (!existsSync(file)) return undefined;
  const s = readSettings(file);
  if (!s) return { file, events: new Set(), commands: [], plugin: undefined, hooksDisabled: false, wrapEnv: false, wrapHook: false, env: {} };
  const events = new Set<string>();
  const commands: string[] = [];
  let wrapHook = false;
  const hooks = (s['hooks'] ?? {}) as Record<string, { matcher?: unknown; hooks?: { command?: unknown }[] }[]>;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of g?.hooks ?? []) {
        if (isHushoutCommand(h?.command)) {
          if (event === 'PreToolUse' && String(g.matcher ?? '').split('|').includes('Bash')) wrapHook = true;
          events.add(event);
          commands.push(h.command);
        }
      }
    }
  }
  const enabled = (s['enabledPlugins'] ?? {}) as Record<string, unknown>;
  const entries = Object.entries(enabled).filter(([k, v]) => k.split('@')[0] === MARKER && typeof v === 'boolean');
  const plugin = entries.length ? entries.some(([, v]) => v === true) : undefined;
  const env = (s['env'] ?? {}) as Record<string, unknown>;
  return {
    file,
    events,
    commands: [...new Set(commands)],
    plugin,
    hooksDisabled: s['disableAllHooks'] === true,
    env,
    wrapEnv: env[WRAP_ENV] === '1',
    wrapHook,
  };
}

/** Absolute paths in a command written by `hushout install`: `"<node>" "<cli>" hook`, where Node may be unquoted. */
function installedPaths(command: string): string[] {
  const m = /^(?:"([^"]+)"|([^\s"]+)) "([^"]+)" hook$/.exec(command.trim());
  return m ? [(m[1] ?? m[2])!, m[3]!] : [];
}

/**
 * Where Claude Code installed the hushout plugin for this directory, from ~/.claude/plugins/installed_plugins.json.
 * That file is Claude Code's internal state, not a documented interface, so this is best effort: undefined means "couldn't tell".
 */
export function pluginInstallPaths(home: string, cwd: string): string[] | undefined {
  try {
    const j = JSON.parse(readFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    const same = (a: string, b: string) =>
      process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
    const out: string[] = [];
    for (const [key, entries] of Object.entries(j?.plugins ?? {})) {
      if (key.split('@')[0] !== MARKER || !Array.isArray(entries)) continue;
      for (const e of entries as { scope?: string; installPath?: string; projectPath?: string }[]) {
        if (typeof e?.installPath !== 'string') continue;
        if (e.scope === 'user' || (typeof e.projectPath === 'string' && same(e.projectPath, cwd))) out.push(e.installPath);
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

function selfTest(cli: string, cwd: string, node = process.execPath, label = 'self-test'): Check {
  // Built at runtime so no token-shaped literal sits in the source.
  const fake = 'gh' + 'p_' + 'D0ct0rSelfTest'.repeat(3).slice(0, 36);
  const event = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_response: { stdout: `token=${fake}`, stderr: '', interrupted: false, isImage: false },
    cwd,
  };
  const t = performance.now();
  const r = spawnSync(node, [cli, 'hook'], { input: JSON.stringify(event), encoding: 'utf8', timeout: 20_000 });
  const ms = Math.round(performance.now() - t);
  if (r.error) return { level: 'fail', message: `${label}: could not start ${node} (${r.error.message})` };
  if (r.status !== 0) return { level: 'fail', message: `${label}: the hook exited with ${r.status ?? r.signal} (${r.stderr.trim()})` };
  try {
    const out = JSON.parse(r.stdout).hookSpecificOutput?.updatedToolOutput?.stdout as string;
    if (out && !out.includes(fake) && out.includes('[REDACTED:github-token]')) {
      return { level: 'ok', message: `${label}: a fake GitHub token was redacted by the hook (${ms} ms incl. Node startup)` };
    }
  } catch {
    /* fall through */
  }
  return { level: 'fail', message: `${label}: the hook did not redact a fake GitHub token` };
}

/** Runs a failing command through the launcher, as Claude Code does, and checks that its output is redacted and its exit status kept. */
function shellTest(launcher: string, cwd: string, env: NodeJS.ProcessEnv): Check {
  const label = 'shell protection';
  if (!existsSync(launcher)) return { level: 'fail', message: `${label}: ${launcher} is missing, so every Bash command fails; run \`hushout install --protect-shell\` again` };
  const fake = ['gh', 'p_', 'D0ct0rSelfTest'.repeat(3).slice(0, 36)];
  const { AI_AGENT: _agent, ...clean } = env;
  const bash = process.platform === 'win32' ? [env['CLAUDE_CODE_GIT_BASH_PATH'], env['SHELL']].find((p) => p && win32.isAbsolute(p)) : 'sh';
  if (!bash) return { level: 'warn', message: `${label}: on, but not tested, because Git Bash was not found. Run \`hushout doctor\` in Git Bash to test it` };
  const r = spawnSync(bash, [launcher, `printf '%s%s%s\\n' ${fake.join(' ')}; exit 7`], { cwd, env: clean, encoding: 'utf8', timeout: 20_000 });
  const ok = r.status === 7 && r.stdout.includes('[REDACTED:github-token]') && !(r.stdout + r.stderr).includes(fake.join(''));
  return ok
    ? { level: 'ok', message: `${label} (experimental): the output of a failing command was redacted and its exit status kept` }
    : { level: 'fail', message: `${label}: a failing test command was not handled correctly (status ${r.status ?? r.error?.message ?? r.signal}); run \`hushout install --protect-shell\` again` };
}

export function runDoctor(opts: DoctorOptions): Check[] {
  const home = opts.home ?? homedir();
  const checks: Check[] = [];

  const major = Number(process.versions.node.split('.')[0]);
  checks.push(
    major >= 22
      ? { level: 'ok', message: `Node ${process.versions.node}` }
      : { level: 'fail', message: `Node ${process.versions.node}: hushout needs Node 22 or newer` },
  );

  const files = [
    join(home, '.claude', 'settings.json'),
    resolve(opts.cwd, '.claude', 'settings.json'),
    resolve(opts.cwd, '.claude', 'settings.local.json'),
  ];
  const found = files.map(inspect).filter((f): f is Found => f !== undefined);
  let installed = false;
  // Files are in precedence order (user < project < local): the most specific file that mentions the plugin decides.
  const decider = [...found].reverse().find((f) => f.plugin !== undefined);
  const pluginEnabled = decider?.plugin === true;
  if (decider) {
    const overridden = found.filter((f) => f !== decider && f.plugin !== undefined && f.plugin !== decider.plugin);
    const note = overridden.length ? ` (overrides ${overridden.map((f) => f.file).join(', ')})` : '';
    if (pluginEnabled) {
      installed = true;
      checks.push({ level: 'ok', message: `${decider.file}: hushout plugin enabled${note}` });
    }
  }
  for (const f of found) {
    if (f.wrapEnv || f.wrapHook) {
      checks.push({
        level: 'warn',
        message: `${f.file}: --wrap-secret-commands was removed in 0.5.0 and no longer does anything, so the output of failing commands is NOT redacted; run \`hushout install\` again with the same scope to clean up (README, "Failed commands")`,
      });
    }
    if (f.hooksDisabled) checks.push({ level: 'fail', message: `${f.file}: disableAllHooks is true, so no hook (hushout included) runs` });
    if (f.events.size === 0) continue;
    installed = true;
    const missing = Object.keys(EVENTS).filter((e) => !f.events.has(e));
    checks.push(
      missing.length === 0
        ? { level: 'ok', message: `${f.file}: hooks installed (${[...f.events].join(', ')})` }
        : f.events.has('PostToolUse')
          ? { level: 'warn', message: `${f.file}: missing ${missing.join(', ')}; run \`hushout install\` again to update` }
          : { level: 'fail', message: `${f.file}: no PostToolUse hook, so nothing is redacted; run \`hushout install\`` },
    );
    for (const cmd of f.commands) {
      const stale = installedPaths(cmd).filter((p) => !existsSync(p));
      if (stale.length) {
        checks.push({
          level: 'fail',
          message: `${f.file}: the hook points to ${stale.join(' and ')}, which no longer exists; run \`hushout install\` again`,
        });
      }
      if (process.platform === 'win32' && cmd.trim().startsWith('"')) {
        checks.push({
          level: 'warn',
          message: `${f.file}: this hook works in Claude Code, but GitHub Copilot CLI, which also reads this file, cannot start it on Windows, so secrets are NOT redacted there; run \`hushout install\` again to update it. If this warning stays, install Node.js in a folder whose path has only letters, digits, dots, hyphens and underscores`,
        });
      }
    }
  }
  if (!installed) {
    checks.push(
      decider && !pluginEnabled
        ? {
            level: 'fail',
            message: `${decider.file}: the hushout plugin is installed but disabled here, so nothing is redacted; run \`claude plugin enable hushout@hushout\` (with the matching --scope)`,
          }
        : { level: 'fail', message: 'hushout is not installed in Claude Code settings here: run `hushout install`, or install the plugin' },
    );
  }

  // Effective hushout settings: the most specific settings file wins, then the environment doctor runs in.
  const setting = (name: string): string | undefined => {
    for (const f of [...found].reverse()) if (typeof f.env[name] === 'string') return f.env[name] as string;
    return (opts.env ?? process.env)[name];
  };
  const mode = promptScanMode({ HUSHOUT_PROMPT_SCAN: setting('HUSHOUT_PROMPT_SCAN') });
  checks.push({
    level: 'ok',
    message:
      `settings: prompt scanning = ${mode}${mode === 'block' && !setting('HUSHOUT_PROMPT_SCAN') ? ' (default)' : ''}; ` +
      `if redaction errors = ${setting('HUSHOUT_FAIL_OPEN') === '1' ? 'pass output through (HUSHOUT_FAIL_OPEN=1)' : 'withhold output (default)'}`,
  });

  checks.push(selfTest(opts.cli, opts.cwd));
  const prefix = setting(PREFIX_ENV);
  if (isOurLauncher(prefix)) checks.push(shellTest(prefix, opts.cwd, opts.env ?? process.env));

  // The plugin runs its own copy with `node` from PATH: test that copy the same way, not only this CLI.
  if (pluginEnabled) {
    const paths = pluginInstallPaths(home, opts.cwd);
    if (!paths?.length) {
      checks.push({ level: 'warn', message: 'plugin enabled, but its installed files could not be located to self-test them' });
    }
    for (const p of paths ?? []) {
      const cli = join(p, 'dist', 'src', 'cli.js');
      checks.push(
        existsSync(cli)
          ? selfTest(cli, opts.cwd, 'node', `plugin self-test (${p}, started with \`node\` from PATH like Claude Code)`)
          : { level: 'fail', message: `plugin files missing at ${p}; reinstall the plugin` },
      );
    }
  }

  const known = collectKnownSecrets({ cwd: opts.cwd, home, env: opts.env });
  const names = [...new Set(known.map((k) => k.name))];
  checks.push({
    level: 'ok',
    message: names.length
      ? `${names.length} secret value(s) known by exact match here: ${names.slice(0, 15).join(', ')}${names.length > 15 ? ', …' : ''}`
      : 'no secret values known by exact match here (pattern rules still apply)',
  });
  return checks;
}
