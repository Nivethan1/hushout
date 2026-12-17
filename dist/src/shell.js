/**
 * Redacts the output of every Bash command Claude Code runs, including the ones no hook can change: failed, background and timed-out
 * commands. EXPERIMENTAL, opt-in (`hushout install --protect-shell`).
 *
 * It uses Claude Code's documented CLAUDE_CODE_SHELL_PREFIX setting: Claude Code starts `<prefix> '<command>'` instead of `<command>`.
 * Unlike a hook that rewrites commands, this happens after the permission check, so deny rules still see the original command
 * (observed on 2.1.350, Windows).
 *
 * The launcher (a small sh script, because the setting takes one path) starts two processes:
 *   front (shell-front.ts): what Claude Code waits for. Ends with the command's exit status as soon as the command ends.
 *   back (`hushout shell`, this file): runs the command and redacts. Stays while programs the command left running (`server &`) still
 *          hold its output, because ending it would break their output, and waiting for them would hang Claude Code.
 */
import { spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { basename, isAbsolute, win32 } from 'node:path';
import { constants } from 'node:os';
import { pump, windowsCommand } from './exec.js';
import { createRedactor, summarize } from './redact.js';
import { collectKnownSecrets } from './secrets.js';
import { StreamRedactor } from './stream.js';
/** How long to wait for the output to close after the command ended, before treating what is left as a background program's. */
const GRACE_MS = 200;
/** Variables the launcher changes for hushout's own processes. The command gets them back as they were: `=value`, or empty for unset. */
const CHANGED = ['MSYS2_ARG_CONV_EXCL', 'MSYS2_ENV_CONV_EXCL', 'NODE_OPTIONS'];
const saved = (name) => `HUSHOUT_SAVED_${name}`;
/** The shell Claude Code prepared the command for: the snapshot it loads is named after it. $SHELL may be another one, such as fish. */
export function shellFor(command, env, platform = process.platform) {
    const kind = /[\\/]snapshot-(bash|zsh)-/.exec(command)?.[1];
    const name = (p) => basename(p.replace(/\\/g, '/')).replace(/\.exe$/i, '');
    const full = platform === 'win32' ? win32.isAbsolute : isAbsolute;
    const usable = [env['CLAUDE_CODE_SHELL'], env['SHELL']].find((p) => p && full(p) && (kind ? name(p) === kind : /^(bash|zsh|sh)$/.test(name(p))));
    // Windows also looks in the current folder for a bare name, where a repository could supply its own bash.exe.
    return usable ?? (platform === 'win32' ? windowsCommand(kind ?? 'bash', [], env).file : (kind ?? 'bash'));
}
function commandEnv(env) {
    const out = { ...env };
    for (const name of CHANGED) {
        const was = out[saved(name)];
        delete out[saved(name)];
        if (was === undefined)
            continue; // not started by the launcher
        if (was.startsWith('='))
            out[name] = was.slice(1);
        else
            delete out[name];
    }
    return out;
}
/** 128 + signal, as shells report it. Git Bash passes a signal on as signal * 256, which would turn into 0 (success) on the way out. */
export function exitStatus(code, signal, platform = process.platform) {
    if (code === null)
        return 128 + (signal ? constants.signals[signal] : 0);
    return platform === 'win32' && code > 255 && code < 65 * 256 && code % 256 === 0 ? 128 + code / 256 : code;
}
/** Claude Code sends both outputs of a command to one file. Then one pipe for both keeps their order. */
function sameOutput() {
    try {
        const [a, b] = [fstatSync(1, { bigint: true }), fstatSync(2, { bigint: true })];
        return a.isFile() && a.ino === b.ino && a.dev === b.dev;
    }
    catch {
        return false;
    }
}
function stop(child) {
    if (process.platform === 'win32' && child.pid) {
        const taskkill = win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
    }
    else
        child.kill();
}
/** The back process. Reports the exit status to shell-front.ts as soon as the command has ended. */
export async function runShell(command, env = process.env) {
    let reported = false;
    const report = async (code) => {
        reported = true;
        if (!process.connected)
            return;
        await new Promise((ok) => process.send(code, () => ok()));
        if (process.connected)
            process.disconnect();
    };
    const childEnv = commandEnv(env);
    const merge = sameOutput();
    let child;
    let redactors;
    try {
        const known = collectKnownSecrets({
            cwd: process.cwd(),
            env: childEnv,
            onUnreadable: (path) => void process.stderr.write(`hushout: warning: can't read ${path}, so its values are only redacted if their format is known.\n`),
        });
        const redactor = createRedactor(known);
        redactors = [1, 2].map(() => new StreamRedactor(redactor, known));
        child = spawn(shellFor(command, childEnv), ['-c', merge ? `exec 2>&1\n${command}` : command], { stdio: ['inherit', 'pipe', 'pipe'], env: childEnv, windowsHide: true });
        await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
    }
    catch (err) {
        process.stderr.write(`hushout: the command was not run: ${err.message}\n`);
        await report(126);
        return 126;
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.on(signal, () => child.kill(signal));
    // The front process was stopped: so is the command.
    if (process.connected)
        process.once('disconnect', () => void (reported || stop(child)));
    const exit = new Promise((done) => child.once('exit', (code, signal) => done(exitStatus(code, signal))));
    const controls = [{}, {}];
    const outputs = [pump(child.stdout, process.stdout, redactors[0], controls[0])];
    outputs.push(pump(child.stderr, process.stderr, redactors[1], controls[1]));
    const output = Promise.all(outputs);
    const code = await exit;
    const closed = await Promise.race([output.then(() => true), new Promise((ok) => setTimeout(() => ok(false), GRACE_MS).unref())]);
    if (!closed)
        for (const c of controls)
            c.flush?.();
    const hits = new Map();
    for (const r of redactors)
        for (const [id, n] of r.hits)
            hits.set(id, (hits.get(id) ?? 0) + n);
    const note = closed && hits.size ? `hushout: redacted ${summarize(hits)}. The [REDACTED:...] markers are intentional; the command itself ran normally.\n` : '';
    // Wait until it is written: the front process ends right after this.
    await new Promise((ok) => process.stderr.write(note, () => ok()));
    await new Promise((ok) => process.stdout.write('', () => ok()));
    await report(code);
    await output;
    return code;
}
/** Runs "$1" directly, in the shell it was written for: hooks and MCP servers in bash (or sh), as Claude Code's documentation shows. */
const DIRECT = `case "$1" in
    */snapshot-zsh-*) exec zsh -c "$1" ;;
  esac
  [ -x /bin/bash ] && exec /bin/bash -c "$1"
  exec /bin/sh -c "$1"`;
/** The script CLAUDE_CODE_SHELL_PREFIX points to. `node` and `front` (shell-front.js) are absolute paths, already checked for shell metacharacters. */
export function launcherScript(node, front) {
    return `#!/bin/sh
# Written by "hushout install --protect-shell". Redacts the output of Claude Code's Bash commands. "hushout uninstall" turns it off.
direct() {
  ${DIRECT}
}
case "\${AI_AGENT-}" in
  # Hooks, MCP servers and the status line also start through this file. Their output is data for Claude Code, so it stays as it is.
  *_harness) direct "$1" ;;
esac
if [ ! -f "${front}" ]; then
  echo "hushout: the command was not run, because hushout is missing (${front}). Reinstall hushout, or remove CLAUDE_CODE_SHELL_PREFIX from Claude Code's settings." >&2
  exit 126
fi
# For hushout's own processes only: Git Bash would change values that look like paths, and NODE_OPTIONS could load code from a project.
${CHANGED.map((n) => `export ${saved(n)}="\${${n}+=}\${${n}-}"`).join('\n')}
unset NODE_OPTIONS
MSYS2_ARG_CONV_EXCL='*' MSYS2_ENV_CONV_EXCL='*' exec "${node}" "${front}" "$1"
`;
}
/** What uninstall leaves behind: open sessions keep the setting until they restart, and their commands would fail without the file. */
export const UNINSTALLED_LAUNCHER = `#!/bin/sh
# hushout was uninstalled. This file can be deleted once Claude Code has been restarted.
direct() {
  ${DIRECT}
}
direct "$1"
`;
