/**
 * What hushout needs to know about a coding agent other than Claude Code.
 *
 * An adapter only translates: `parse` turns the agent's hook payload into one of a few events, and the other functions turn
 * hushout's decision into the answer that agent understands. Detection, redaction and failure handling are shared (run.ts), so an
 * adapter never sees a secret it has to handle itself. Claude Code keeps its own path in hook.ts.
 */
import type { HookEvents } from '../install.js';
import type { Hits, Redactor } from '../redact.js';
import type { Agent } from './identify.js';

/** Field hushout adds to payloads that don't name their event, from `--event`. */
export const EVENT_HINT = 'hushout_event';

export type AgentEvent =
  /** A tool finished and the model is about to see `output` (any JSON value; its shape is kept). */
  | { kind: 'output'; tool: string; output: unknown }
  /** A tool failed and the agent does not let hooks replace its error text. */
  | { kind: 'failure'; tool: string; error: unknown }
  | { kind: 'prompt'; prompt: string }
  /** A tool is about to write a file; `markers` is how many [REDACTED:...] markers it would add. */
  | { kind: 'write'; tool: string; markers: number }
  /** Known event, nothing to protect. */
  | { kind: 'none' }
  /** Tool output in a shape this adapter doesn't know. hushout warns instead of passing it silently. */
  | { kind: 'unrecognised' };

/** Reported by `hushout doctor --agent <name>`. Only claim what a live test has shown. */
export interface Capability {
  what: string;
  covered: 'yes' | 'partly' | 'no';
  note?: string;
}

export interface SetupContext {
  home: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Where and how `hushout install --agent <name>` registers the hook. */
export interface AgentSetup {
  userFile(ctx: SetupContext): string;
  projectFile(ctx: SetupContext): string;
  /** What the user still has to do; printed after installing and by doctor. */
  next: string;
}

/** Agents that run a command per event. */
export interface HookSetup extends AgentSetup {
  /** File layout: 'claude' (shared file, matcher groups) or 'copilot' (a file of hushout's own). */
  format: 'claude' | 'copilot';
  events: HookEvents;
  /** A payload for doctor's self-test: a shell command that printed `text`. */
  sample(text: string, cwd: string): Record<string, unknown>;
}

/** Agents that load hushout as a plugin. */
export interface PluginSetup extends AgentSetup {
  format: 'opencode';
}

export interface AgentInfo {
  /** Value of `--agent`. */
  agent: string;
  label: string;
  capabilities: readonly Capability[];
  setup: HookSetup | PluginSetup;
}

export interface AgentAdapter extends AgentInfo {
  setup: HookSetup;
  agent: Exclude<Agent, 'unknown' | 'claude'>;
  /** Does the agent itself add the content of `@file` mentions to the prompt (so no tool hook sees it)? */
  attachesMentions: boolean;
  parse(payload: Record<string, unknown>): AgentEvent;
  /**
   * For agents that only take text: redact `output` while turning it into text. Throwing withholds the whole result.
   * Without it, the shared engine redacts the value and keeps its shape.
   */
  renderOutput?(output: unknown, r: Redactor, hits: Hits): string;
  /** Answer that makes the model see `output` instead of the original. `note` explains the markers to the model. */
  replaceOutput(output: unknown, note: string, payload: Record<string, unknown>): object;
  /** Tell the model that a failed call's error text contained secrets. Only for agents that report 'failure' events. */
  warnFailure?(note: string, payload: Record<string, unknown>): object;
  blockPrompt(reason: string, payload: Record<string, unknown>): object;
  /** Let the prompt through, with a note to the model. Undefined: the agent has no way to do that. */
  warnPrompt(note: string, payload: Record<string, unknown>): object | undefined;
  stopWrite(reason: string, payload: Record<string, unknown>): object;
}
