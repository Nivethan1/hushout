/**
 * The process Claude Code waits for when `install --protect-shell` is on; see shell.ts. Its own file, with only built-in imports,
 * because it runs for every Bash command. Usage: node shell-front.js <command>
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), 'shell', ...process.argv.slice(2)], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    // Windows ends ordinary children together with their parent. Elsewhere, staying in the group lets Claude Code stop everything at once.
    detached: process.platform === 'win32',
    windowsHide: true,
});
const finish = (code) => {
    process.exitCode = code;
    if (child.connected)
        child.disconnect();
    child.unref();
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => child.kill(signal));
child.once('message', (code) => finish(Number(code)));
child.once('error', (err) => {
    process.stderr.write(`hushout: the command was not run: ${err.message}\n`);
    finish(126);
});
child.once('exit', (code, signal) => finish(code ?? 128 + (signal ? constants.signals[signal] : 0)));
