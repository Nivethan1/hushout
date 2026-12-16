/** `install`, `uninstall` and `doctor` for agents with an adapter. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Check } from '../doctor.js';
import { install, isHushoutCommand, uninstall } from '../install.js';
import type { AgentInfo, HookSetup, SetupContext } from './adapter.js';
import { createPlugin, type PluginContext } from './opencode.js';

export type Scope = 'user' | 'project';

export function hooksFile(adapter: AgentInfo, scope: Scope, ctx: SetupContext): string {
  return scope === 'project' ? adapter.setup.projectFile(ctx) : adapter.setup.userFile(ctx);
}

/**
 * Hook command, with absolute paths so that nothing on PATH or in a repository can stand in for Node. Codex and Copilot CLI both start
 * hooks through PowerShell on Windows (observed), where a quoted path needs `&` to be run, and through a POSIX shell elsewhere.
 */
export function agentHookCommand(agent: string, cli: string, event?: string, node = process.execPath, platform: string = process.platform): string {
  const windows = platform === 'win32';
  const paths = [node, cli].map((p) => (windows ? p.replace(/\\/g, '/') : p));
  for (const p of paths) {
    if (/["\u201c-\u201e`$\\!\r\n]/.test(p)) throw new Error(`install path contains shell metacharacters (${p})`);
  }
  return `${windows ? '& ' : ''}"${paths[0]}" "${paths[1]}" hook --agent ${agent}${event ? ` --event ${event}` : ''}`;
}

/** The exact command hushout registers for an event. Copilot's payloads don't name their event, so the command does. */
function commandFor(adapter: AgentInfo, cli: string, event: string): string {
  return agentHookCommand(adapter.agent, cli, adapter.setup.format === 'copilot' ? event : undefined);
}

const PLUGIN_HEADER = '// Written by `hushout install --agent opencode`. Remove it with `hushout uninstall --agent opencode`.';

/**
 * The file OpenCode loads. If hushout itself is gone (uninstalled, moved), output is withheld with an explanation: an import error
 * would make OpenCode carry on without the plugin.
 */
function pluginStub(cli: string): string {
  const url = JSON.stringify(pathToFileURL(join(dirname(cli), 'agents', 'opencode.js')).href);
  return `${PLUGIN_HEADER}
let plugin;
try {
  plugin = (await import(${url})).default;
  if (typeof plugin?.setup !== 'function') throw new Error('not a hushout plugin');
} catch {
  const stop = async () => {
    throw new Error('hushout could not be loaded, so this was withheld. Reinstall hushout, or delete ' + import.meta.url);
  };
  plugin = {
    id: 'hushout',
    setup: async (ctx) => {
      for (const name of ['context', 'compaction', 'generate', 'title', 'prompt', 'http.request']) {
        try { await ctx.session.hook(name, stop); } catch {}
      }
      try { await ctx.tool.hook('execute.after', stop); } catch {}
    },
  };
}
export default plugin;
`;
}

export function installAgent(adapter: AgentInfo, file: string, cli: string): 'installed' | 'updated' {
  if (adapter.setup.format === 'opencode') {
    const existed = existsSync(file);
    if (existed && !readFileSync(file, 'utf8').startsWith(PLUGIN_HEADER)) throw new Error(`${file} exists but is not hushout's; not modifying it.`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, pluginStub(cli), 'utf8');
    return existed ? 'updated' : 'installed';
  }
  if (adapter.setup.format === 'claude') return install(file, commandFor(adapter, cli, ''), { events: adapter.setup.events });
  // Copilot reads every file in its hooks folder, so hushout has one of its own. Anything the user added to it is kept.
  const existed = existsSync(file);
  if (existed && registered(file).size === 0) throw new Error(`${file} exists but is not hushout's; not modifying it.`);
  const config = existed ? withoutOurs(file) : { version: 1, hooks: {} };
  for (const [event, { timeout }] of Object.entries(adapter.setup.events)) {
    (config.hooks[event] ??= []).push({ type: 'command', command: commandFor(adapter, cli, event), timeoutSec: timeout });
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return existed ? 'updated' : 'installed';
}

interface CopilotConfig {
  hooks: Record<string, { command?: unknown; [k: string]: unknown }[]>;
  [k: string]: unknown;
}

/** A Copilot hooks file with hushout's entries removed. */
function withoutOurs(file: string): CopilotConfig {
  const config = JSON.parse(readFileSync(file, 'utf8')) as CopilotConfig;
  const kept = Object.entries(config.hooks).map(([event, list]) => [event, list.filter((h) => !isHushoutCommand(h?.command))] as const);
  return { ...config, hooks: Object.fromEntries(kept.filter(([, list]) => list.length > 0)) };
}

export function uninstallAgent(adapter: AgentInfo, file: string): number {
  if (adapter.setup.format === 'opencode') {
    if (!existsSync(file) || !readFileSync(file, 'utf8').startsWith(PLUGIN_HEADER)) return 0;
    rmSync(file);
    return 1;
  }
  if (adapter.setup.format === 'claude') return uninstall(file);
  const n = existsSync(file) ? [...registered(file).values()].flat().length : 0;
  if (!n) return 0;
  const rest = withoutOurs(file);
  if (Object.keys(rest.hooks).length) writeFileSync(file, JSON.stringify(rest, null, 2) + '\n', 'utf8');
  else rmSync(file);
  return n;
}

/** hushout's commands per event in a hooks file, whatever nesting the agent uses. */
function registered(file: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const hooks = JSON.parse(readFileSync(file, 'utf8'))?.hooks ?? {};
  const commands = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.flatMap(commands)
      : v && typeof v === 'object'
        ? [...commands((v as Record<string, unknown>)['hooks']), ...[(v as Record<string, unknown>)['command']].filter(isHushoutCommand)]
        : [];
  for (const [event, groups] of Object.entries(hooks)) {
    const found = commands(groups);
    if (found.length) out.set(event, found);
  }
  return out;
}

/** Run the plugin against a fake OpenCode: register its hooks, then pass it a tool result. */
async function pluginSelfTest(text: string, cwd: string): Promise<string> {
  const hooks = new Map<string, (e: Record<string, unknown>) => Promise<void>>();
  const hook = (name: string, fn: (e: Record<string, unknown>) => Promise<void>) => void hooks.set(name, fn);
  const ctx: PluginContext = { location: { directory: cwd }, tool: { hook }, session: { hook } };
  await createPlugin().setup(ctx);
  const event: Record<string, unknown> = { tool: 'shell', status: 'completed', result: { content: [{ type: 'text', text }] } };
  await hooks.get('execute.after')?.(event);
  return JSON.stringify(event['result']);
}

async function selfTest(adapter: AgentInfo, cli: string, cwd: string): Promise<Check> {
  // Built at runtime so no token-shaped literal sits in the source.
  const fake = 'gh' + 'p_' + 'D0ct0rSelfTest'.repeat(3).slice(0, 36);
  const text = `before\ntoken=${fake}\nafter`;
  const t = performance.now();
  const answer = adapter.setup.format === 'opencode' ? await pluginSelfTest(text, cwd) : hookSelfTest(adapter.setup, adapter.agent, cli, text, cwd);
  const ms = Math.round(performance.now() - t);
  const ok = !answer.includes(fake) && /before[\s\S]*\[REDACTED:github-token\][\s\S]*after/.test(answer);
  return ok
    ? { level: 'ok', message: `self-test: a fake GitHub token was redacted in ${adapter.label}'s format (${ms} ms)` }
    : { level: 'fail', message: `self-test: the hook did not redact a fake GitHub token in ${adapter.label}'s format` };
}

function hookSelfTest(setup: HookSetup, agent: string, cli: string, text: string, cwd: string): string {
  // The same command the agent runs, through the same kind of shell.
  const command = agentHookCommand(agent, cli, setup.format === 'copilot' ? 'postToolUse' : undefined);
  const [shell, args] =
    process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]] : ['/bin/sh', ['-c', command]];
  const r = spawnSync(shell as string, args as string[], {
    input: JSON.stringify(setup.sample(text, cwd)),
    encoding: 'utf8',
    timeout: 20_000,
  });
  return r.status === 0 ? r.stdout : '';
}

export async function runAgentDoctor(adapter: AgentInfo, ctx: SetupContext, cli: string): Promise<Check[]> {
  const checks: Check[] = [];
  let installed = false;
  for (const file of new Set([hooksFile(adapter, 'user', ctx), hooksFile(adapter, 'project', ctx)])) {
    if (!existsSync(file)) continue;
    if (adapter.setup.format === 'opencode') {
      installed = true;
      checks.push(
        readFileSync(file, 'utf8') === pluginStub(cli)
          ? { level: 'ok', message: `${file}: plugin installed` }
          : { level: 'fail', message: `${file}: not the plugin this hushout writes (moved or updated?); run \`hushout install --agent opencode\` again` },
      );
      continue;
    }
    let found: Map<string, string[]>;
    try {
      found = registered(file);
    } catch {
      checks.push({ level: 'fail', message: `${file}: not valid JSON` });
      continue;
    }
    if (found.size === 0) continue;
    installed = true;
    const missing = Object.keys(adapter.setup.events).filter((e) => !found.has(e));
    checks.push(
      missing.length
        ? { level: 'fail', message: `${file}: missing ${missing.join(', ')}; run \`hushout install --agent ${adapter.agent}\` again` }
        : { level: 'ok', message: `${file}: hooks installed (${[...found.keys()].join(', ')})` },
    );
    // Compared, never run: a project's hooks file comes from the repository.
    const stale = [...found].some(([event, commands]) => commands.some((c) => c !== commandFor(adapter, cli, event)));
    if (stale) {
      checks.push({
        level: 'fail',
        message: `${file}: the hook command is not the one this hushout writes (moved, or Node changed?); run \`hushout install --agent ${adapter.agent}\` again`,
      });
    }
  }
  if (!installed) checks.push({ level: 'fail', message: `hushout is not installed in ${adapter.label}: run \`hushout install --agent ${adapter.agent}\`` });
  else checks.push({ level: 'warn', message: `hushout can't see whether it is active. ${adapter.setup.next}` });
  checks.push(await selfTest(adapter, cli, ctx.cwd));
  checks.push({ level: 'warn', message: `${adapter.label} support is experimental. Observed coverage:` });
  for (const c of adapter.capabilities) {
    checks.push({ level: c.covered === 'yes' ? 'ok' : 'warn', message: `${c.what}: ${c.covered}${c.note ? ` (${c.note})` : ''}` });
  }
  return checks;
}
