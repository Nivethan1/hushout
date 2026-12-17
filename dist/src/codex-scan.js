import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
/**
 * Inspect selected local Codex records as bytes decoded to UTF-8. Never open a
 * database connection (even read-only SQLite can create shared memory files).
 * Count files, not matches: overlapped chunks and WAL pages can repeat data.
 */
export async function scanCodex(root, r) {
    const groups = new Map();
    let incomplete = false;
    let found = false;
    async function check(path, group) {
        const counts = groups.get(group) ?? { flagged: 0, checked: 0 };
        groups.set(group, counts);
        try {
            const st = await lstat(path);
            if (!st.isFile()) {
                incomplete = true;
                return;
            }
            const hits = new Map();
            let tail = '';
            if (st.size > 0) {
                const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024, end: st.size - 1 });
                for await (const chunk of stream) {
                    const text = tail + chunk;
                    r.string(text, hits);
                    if (hits.size)
                        break;
                    tail = text.slice(-8192);
                }
                if (!hits.size && stream.bytesRead < st.size)
                    incomplete = true;
            }
            counts.checked++;
            if (hits.size) {
                counts.flagged++;
                found = true;
            }
        }
        catch {
            incomplete = true;
        }
    }
    async function walk(dir, group, depth = 0) {
        try {
            if (depth > 6 || !(await lstat(dir)).isDirectory()) {
                incomplete = true;
                return;
            }
            for (const entry of await readdir(dir, { withFileTypes: true })) {
                const name = entry.name;
                const path = join(dir, name);
                if (!group) {
                    if (name === 'sessions' || name === 'archived_sessions' || name === 'log')
                        await walk(path, name, 1);
                    else if (name === 'history.jsonl' || name === 'session_index.jsonl')
                        await check(path, 'history');
                    else if (/^(?:state|thread_history|logs)_\d+\.sqlite(?:-wal|-journal)?$/.test(name))
                        await check(path, 'SQLite');
                }
                else if (group === 'log') {
                    if (name === 'codex-tui.log')
                        await check(path, group);
                }
                else if (entry.isDirectory())
                    await walk(path, group, depth + 1);
                else if (entry.isSymbolicLink())
                    incomplete = true;
                else if (name.endsWith('.jsonl'))
                    await check(path, group);
            }
        }
        catch {
            incomplete = true;
        }
    }
    await walk(root);
    console.log('Codex files with possible secrets / files checked (read-only UTF-8 scan, including selected SQLite files and WALs):');
    for (const [group, n] of groups)
        console.log(group + ': ' + n.flagged + '/' + n.checked);
    console.log('Only contiguous, recognisable values in selected local files can be detected. This cannot establish what the model saw.');
    if (found)
        console.log('Review locally and rotate exposed credentials. No records were changed.');
    if (incomplete || !groups.size) {
        console.error('Codex scan incomplete: no records or some records unavailable. Check CODEX_HOME and access.');
        // A possible exposure outranks an incomplete scan: scripts that check for 1 must not miss it.
        if (!found)
            return 2;
    }
    return found ? 1 : 0;
}
