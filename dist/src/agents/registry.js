import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { opencode } from './opencode.js';
/** Agents with an adapter. Claude Code is not here: it is the default and has its own path in hook.ts. */
export const ADAPTERS = [codex, copilot];
export function adapterFor(agent) {
    return ADAPTERS.find((a) => a.agent === agent);
}
/** Agents `install`, `uninstall` and `doctor` know besides Claude Code. OpenCode loads a plugin, so it has no hook adapter. */
export const AGENTS = [...ADAPTERS, opencode];
export function agentInfo(agent) {
    return AGENTS.find((a) => a.agent === agent);
}
