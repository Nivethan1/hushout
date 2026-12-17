/**
 * Adds/removes the hushout hooks in a Claude Code settings.json.
 * Idempotent, preserves all other settings, refuses to touch invalid JSON,
 * and writes a one-time backup next to the file.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { launcherScript, UNINSTALLED_LAUNCHER } from './shell.js';

interface HookCommand {
  type: string;
  command?: string;
  [k: string]: unknown;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
  [k: string]: unknown;
}
type Settings = { hooks?: Record<string, HookGroup[]>; env?: Record<string, unknown>; [k: string]: unknown };

/**
 * Setting of the Bash wrapping that 0.3.0 to 0.4.1 offered (`--wrap-secret-commands`). Removed in 0.5.0: rewriting a command before Claude
 * Code checks it can stop the user's deny rules from matching. Nothing reads it now; install and uninstall clean it up, doctor reports it.
 */
export const WRAP_ENV = 'HUSHOUT_WRAP_SECRET_COMMANDS';

/** Claude Code's setting for a program that starts its shell commands; see shell.ts. */
export const PREFIX_ENV = 'CLAUDE_CODE_SHELL_PREFIX';
const slashes = (p: string) => p.replace(/\\/g, '/');
export const isOurLauncher = (value: unknown): value is string => typeof value === 'string' && /^hushout-shell-[0-9a-f]{12}\.sh$/.test(basename(slashes(value)));
/** One launcher per settings file, so that uninstalling one scope leaves the others alone. Never inside a project, where a checkout could replace it. */
const launcherPath = (settings: string, home: string) =>
  slashes(resolve(home, '.claude', `hushout-shell-${createHash('sha256').update(resolve(settings)).digest('hex').slice(0, 12)}.sh`));

export const MARKER = 'hushout';

/**
 * Is this hook command one that `hushout install` wrote? It runs a hushout cli.js with the `hook` subcommand. The path
 * usually contains "hushout" (npm installs, a clone named hushout), but a clone can live in any folder, so a command
 * whose script is `<dir>/dist/src/cli.js` in a package named hushout counts too. Before 0.4.1 such hooks were
 * invisible to `doctor` and left behind by `uninstall`.
 */
export function isHushoutCommand(command: unknown): command is string {
  if (typeof command !== 'string') return false;
  // Match the whole invocation. A project path, an argument or another command can also mention hushout.
  const match = /^(?:& )?(?:(?:npx (?:-y )?)?hushout|(?:"[^"]+"|[^\s"]+) "([^"]*[\\/]cli\.js)") hook(?: --agent \w+(?: --event \w+)?)?$/.exec(command.trim());
  if (!match) return false;
  const script = match[1];
  if (!script || /(?:^|[\\/])hushout[\\/](?:dist[\\/]src[\\/])?cli\.js$/.test(script)) return true;
  if (!/[\\/]dist[\\/]src[\\/]cli\.js$/.test(script)) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(script), '..', '..', 'package.json'), 'utf8'));
    return pkg?.name === MARKER;
  } catch {
    return false;
  }
}

/** The 8.3 form of a Windows path (C:/PROGRA~1/nodejs/node.exe), which needs no quotes. Undefined where the drive has no such names. */
function shortPath(path: string): string | undefined {
  try {
    const cmd = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const env = { ...process.env, HUSHOUT_PATH: path.replace(/\//g, '\\') };
    const short = spawnSync(cmd, ['/d', '/c', 'for %I in ("%HUSHOUT_PATH%") do @echo %~sI'], { env, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 10_000 }).stdout;
    return realpathSync.native(short.trim()) === realpathSync.native(path) ? short.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The command runs through a shell: no characters that could break out of double quotes. PowerShell accepts curly ones too. */
const quotable = (path: string) => !/["\u201c-\u201e`$\\!\r\n]/.test(path);

/**
 * Command written into Claude Code's settings.json: absolute paths, with forward slashes for any shell.
 *
 * Other agents read that file too. GitHub Copilot CLI starts hooks through PowerShell on Windows, where a command that begins with a
 * quoted path is a syntax error: the hook never runs and the secret is sent (observed on 1.0.127). So on Windows the path to Node is
 * written without quotes, in its short form if it contains a space. Never just `node`: the folder or PATH could supply another one.
 */
export function claudeHookCommand(cli: string, node = process.execPath, platform: string = process.platform, short = shortPath): string {
  for (const p of [slashes(node), slashes(cli)]) {
    if (!quotable(p)) throw new Error(`install path contains shell metacharacters (${p}); pass --command explicitly`);
  }
  const plain = platform === 'win32' ? [node, short(node) ?? ''].map(slashes).find((p) => /^[\w:/.~-]+$/.test(p)) : undefined;
  return `${plain ?? `"${slashes(node)}"`} "${slashes(cli)}" hook`;
}

const isOurs = (h: HookCommand) => isHushoutCommand(h.command);

function load(path: string): Settings {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Settings;
  } catch {
    // Node's JSON parser can include input fragments (and credentials) in its message.
    throw new Error(`${path} is not valid JSON; not modifying it.`);
  }
}

/**
 * Write settings. Only install backs up, and only a file that hushout hasn't touched yet, so the backup is always the user's own
 * settings (uninstall used to back up the file it was cleaning, leaving a "backup" that contained hushout's hooks).
 */
function save(path: string, settings: Settings, backupOriginal = false) {
  mkdirSync(dirname(path), { recursive: true });
  const backup = `${path}.hushout-backup`;
  if (backupOriginal && existsSync(path) && !existsSync(backup)) copyFileSync(path, backup);
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

/** Event name → the tools it applies to (all when omitted) and the timeout in seconds. */
export type HookEvents = Readonly<Record<string, { matcher?: string | undefined; timeout: number }>>;

/** Events hushout registers in Claude Code. */
export const EVENTS = {
  PostToolUse: { matcher: '*', timeout: 30 },
  PostToolUseFailure: { matcher: '*', timeout: 30 },
  PreToolUse: { matcher: 'Write|Edit|MultiEdit|NotebookEdit', timeout: 10 },
  // No matcher: UserPromptSubmit doesn't support one.
  UserPromptSubmit: { matcher: undefined, timeout: 10 },
} as const satisfies HookEvents;
const EVENT_NAMES: readonly string[] = Object.keys(EVENTS);

function strip(settings: Settings): number {
  let removed = 0;
  for (const event of EVENT_NAMES) {
    const groups = settings.hooks?.[event];
    if (!groups) continue;
    for (const g of groups) {
      const before = g.hooks?.length ?? 0;
      g.hooks = (g.hooks ?? []).filter((h) => !isOurs(h));
      removed += before - g.hooks.length;
    }
    settings.hooks![event] = groups.filter((g) => (g.hooks?.length ?? 0) > 0);
    if (settings.hooks![event]!.length === 0) delete settings.hooks![event];
  }
  if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  if (settings.env?.[WRAP_ENV] === '1') delete settings.env[WRAP_ENV];
  if (isOurLauncher(settings.env?.[PREFIX_ENV])) delete settings.env![PREFIX_ENV];
  if (settings.env && Object.keys(settings.env).length === 0) delete settings.env;
  return removed;
}

export interface InstallOptions {
  /** Events to register (default: Claude Code's). Other agents that use the same file format pass their own subset. */
  events?: HookEvents;
  /** Path of shell-front.js: also start Bash commands through hushout. Settings that already do so keep doing it when it is given. */
  shellFront?: string | undefined;
  protectShell?: boolean;
  home?: string;
}

export function install(path: string, command: string, opts: InstallOptions = {}): 'installed' | 'updated' {
  const settings = load(path);
  const protect = opts.shellFront !== undefined && (opts.protectShell === true || isOurLauncher(settings.env?.[PREFIX_ENV]));
  const existed = strip(settings) > 0;
  const original = !existed;
  if (protect) {
    if (settings.env?.[PREFIX_ENV] !== undefined) {
      throw new Error(`${path} already sets ${PREFIX_ENV}, and Claude Code accepts only one. Nothing was changed.`);
    }
    const launcher = launcherPath(path, opts.home ?? homedir());
    const [node, front] = [slashes(process.execPath), slashes(opts.shellFront!)];
    for (const p of [node, front]) if (!quotable(p)) throw new Error(`install path contains shell metacharacters (${p}). Nothing was changed.`);
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, launcherScript(node, front), 'utf8');
    chmodSync(launcher, 0o755);
    settings.env = { ...settings.env, [PREFIX_ENV]: launcher };
  }
  settings.hooks ??= {};
  for (const [event, { matcher, timeout }] of Object.entries<HookEvents[string]>(opts.events ?? EVENTS)) {
    // Generous timeout: agents discard a timed-out hook's output, which would let the original through.
    (settings.hooks[event] ??= []).push({ matcher, hooks: [{ type: 'command', command, timeout }] });
  }
  save(path, settings, original);
  return existed ? 'updated' : 'installed';
}

export function uninstall(path: string): number {
  if (!existsSync(path)) return 0;
  const settings = load(path);
  const launcher = settings.env?.[PREFIX_ENV];
  const protects = isOurLauncher(launcher);
  const removed = strip(settings) + (protects ? 1 : 0);
  if (removed) save(path, settings);
  if (protects && existsSync(launcher)) writeFileSync(launcher, UNINSTALLED_LAUNCHER, 'utf8');
  return removed;
}
