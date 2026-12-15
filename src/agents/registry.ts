import type { AgentAdapter } from './adapter.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';

/** Agents with an adapter. Claude Code is not here: it is the default and has its own path in hook.ts. */
export const ADAPTERS: readonly AgentAdapter[] = [codex, copilot];

export function adapterFor(agent: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.agent === agent);
}

/** Values accepted by `--agent`. */
export const AGENT_OPTION = ['claude', ...ADAPTERS.map((a) => a.agent)];
