/**
 * Adds/removes the hushout hooks in a Claude Code settings.json.
 * Idempotent, preserves all other settings, refuses to touch invalid JSON,
 * and writes a one-time backup next to the file.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
/** Setting that turns on the experimental Bash wrapping (src/wrap.ts). */
export const WRAP_ENV = 'HUSHOUT_WRAP_SECRET_COMMANDS';
export const MARKER = 'hushout';
/**
 * Is this hook command one that `hushout install` wrote? It runs a hushout cli.js with the `hook` subcommand. The path
 * usually contains "hushout" (npm installs, a clone named hushout), but a clone can live in any folder, so a command
 * whose script is `<dir>/dist/src/cli.js` in a package named hushout counts too. Before 0.4.1 such hooks were
 * invisible to `doctor` and left behind by `uninstall`.
 */
export function isHushoutCommand(command) {
    if (typeof command !== 'string' || !/ hook\b/.test(command))
        return false;
    if (command.includes(MARKER))
        return true;
    const script = /"([^"]*[\\/]dist[\\/]src[\\/]cli\.js)"/.exec(command)?.[1];
    if (!script || basename(script) !== 'cli.js')
        return false;
    try {
        const pkg = JSON.parse(readFileSync(join(dirname(script), '..', '..', 'package.json'), 'utf8'));
        return pkg?.name === MARKER;
    }
    catch {
        return false;
    }
}
/** Is `node` on PATH the Node.js that runs now? */
function isNodeOnPath(node, env) {
    const path = env['PATH'] ?? env['Path'] ?? '';
    const first = path.split(delimiter).filter(isAbsolute).map((dir) => join(dir, 'node.exe')).find(existsSync);
    return first !== undefined && realpathSync(first).toLowerCase() === realpathSync(node).toLowerCase();
}
/**
 * Command written into Claude Code's settings.json: absolute paths, with forward slashes for any shell.
 *
 * Other agents read that file too. GitHub Copilot CLI starts hooks through PowerShell on Windows, where a command that begins with a
 * quoted path is a syntax error: the hook never runs and the secret is sent (observed on 1.0.127). So on Windows the path to Node is
 * not quoted; if it has to be ("C:/Program Files/..."), `node` is used instead, as the plugin does, provided PATH finds the same Node.
 */
export function claudeHookCommand(cli, node = process.execPath, platform = process.platform, env = process.env) {
    const [n, c] = [node, cli].map((p) => p.replace(/\\/g, '/'));
    // The command runs through a shell. Refuse paths that could break out of double quotes.
    for (const p of [n, c]) {
        if (/["`$\\!\r\n]/.test(p))
            throw new Error(`install path contains shell metacharacters (${p}); pass --command explicitly`);
    }
    const plain = platform !== 'win32' ? undefined : /^[\w:/.-]+$/.test(n) ? n : isNodeOnPath(node, env) ? 'node' : undefined;
    return `${plain ?? `"${n}"`} "${c}" hook`;
}
const isOurs = (h) => isHushoutCommand(h.command);
function load(path) {
    if (!existsSync(path))
        return {};
    const text = readFileSync(path, 'utf8');
    if (!text.trim())
        return {};
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            throw new Error('not an object');
        return parsed;
    }
    catch (e) {
        throw new Error(`${path} is not valid JSON (${e.message}); not modifying it.`);
    }
}
/**
 * Write settings. Only install backs up, and only a file that hushout hasn't touched yet, so the backup is always the user's own
 * settings (uninstall used to back up the file it was cleaning, leaving a "backup" that contained hushout's hooks).
 */
function save(path, settings, backupOriginal = false) {
    mkdirSync(dirname(path), { recursive: true });
    const backup = `${path}.hushout-backup`;
    if (backupOriginal && existsSync(path) && !existsSync(backup))
        copyFileSync(path, backup);
    writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}
/** Events hushout registers in Claude Code. */
export const EVENTS = {
    PostToolUse: { matcher: '*', timeout: 30 },
    PostToolUseFailure: { matcher: '*', timeout: 30 },
    PreToolUse: { matcher: 'Write|Edit|MultiEdit|NotebookEdit', timeout: 10 },
    // No matcher: UserPromptSubmit doesn't support one.
    UserPromptSubmit: { matcher: undefined, timeout: 10 },
};
const EVENT_NAMES = Object.keys(EVENTS);
function strip(settings) {
    let removed = 0;
    for (const event of EVENT_NAMES) {
        const groups = settings.hooks?.[event];
        if (!groups)
            continue;
        for (const g of groups) {
            const before = g.hooks?.length ?? 0;
            g.hooks = (g.hooks ?? []).filter((h) => !isOurs(h));
            removed += before - g.hooks.length;
        }
        settings.hooks[event] = groups.filter((g) => (g.hooks?.length ?? 0) > 0);
        if (settings.hooks[event].length === 0)
            delete settings.hooks[event];
    }
    if (settings.hooks && Object.keys(settings.hooks).length === 0)
        delete settings.hooks;
    if (settings.env?.[WRAP_ENV] === '1') {
        delete settings.env[WRAP_ENV];
        if (Object.keys(settings.env).length === 0)
            delete settings.env;
    }
    return removed;
}
export function install(path, command, opts = {}) {
    const settings = load(path);
    const existed = strip(settings) > 0;
    const original = !existed;
    settings.hooks ??= {};
    for (const [event, { matcher, timeout }] of Object.entries(opts.events ?? EVENTS)) {
        // Generous timeout: agents discard a timed-out hook's output, which would let the original through.
        (settings.hooks[event] ??= []).push({ matcher, hooks: [{ type: 'command', command, timeout }] });
    }
    if (opts.wrapSecretCommands) {
        // A separate Bash group, so users who don't opt in pay no extra hook start-up on every Bash call.
        settings.hooks['PreToolUse'].push({ matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] });
        settings.env = { ...(settings.env ?? {}), [WRAP_ENV]: '1' };
    }
    save(path, settings, original);
    return existed ? 'updated' : 'installed';
}
export function uninstall(path) {
    if (!existsSync(path))
        return 0;
    const settings = load(path);
    const removed = strip(settings);
    if (removed)
        save(path, settings);
    return removed;
}
