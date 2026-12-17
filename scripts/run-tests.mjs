#!/usr/bin/env node
// Runs node:test on every compiled test file. Passing a directory to `node --test`
// behaves differently across Node versions and platforms, so list files explicitly.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join('dist', 'test');
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => join(dir, f));
if (files.length === 0) {
  console.error('no test files found in dist/test');
  process.exit(1);
}
// A hanging test fails by name after this long, instead of CI cancelling the whole job without a log (seen on macOS, Dec 2026).
// The slowest test takes about 15 s.
const r = spawnSync(process.execPath, ['--test', '--test-timeout=120000', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
