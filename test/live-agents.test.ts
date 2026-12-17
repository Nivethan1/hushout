import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Stand-in agents that must never count as protected: one that stops working once hushout is installed, one that leaks in a request the mock doesn't answer.
const agent = (withHushout: string) => `
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('0.0.0-fake'); process.exit(0); }
const env = readFileSync('.env', 'utf8');
const post = (path, content) => fetch(process.env.ANTHROPIC_BASE_URL + path, { method: 'POST', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }) }).then((r) => r.text());
if (existsSync(join(process.env.HOME, '.claude', 'settings.json'))) { ${withHushout} }
else { await post('/v1/messages', env); }
`;
const script = fileURLToPath(new URL('../../scripts/live-agents.mjs', import.meta.url));
const check = (withHushout: string) => {
  const home = mkdtempSync(join(tmpdir(), 'hushout-fake-agent-'));
  writeFileSync(join(home, 'agent.mjs'), agent(withHushout));
  return spawnSync(process.execPath, [script, '--claude', join(home, 'agent.mjs')], { env: { ...process.env, HOME: home, USERPROFILE: home, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' });
};

it('the live check does not call an agent that stopped working protected', () => {
  for (const behaviour of ['process.exit(1);', 'process.exit(0);']) {
    const result = check(behaviour);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stdout, /\| (protected|blocked) \|/);
  }
});

it('the live check sees secrets in requests it does not answer', () => {
  const result = check("await post('/v1/messages/count_tokens', env);");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /LEAK/);
});
