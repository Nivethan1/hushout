/**
 * One hook call for an agent with an adapter. Same engine and same failure policy as the Claude Code path: if redaction throws, the
 * output is withheld unless HUSHOUT_FAIL_OPEN=1. Returns undefined when the adapter doesn't recognise the payload.
 */
import type { HookResult } from '../hook.js';
import { scanPrompt } from '../prompt.js';
import { createRedactor, redactDeep, summarize, withholdDeep, type Hits } from '../redact.js';
import { collectKnownSecrets } from '../secrets.js';
import type { AgentAdapter } from './adapter.js';

export function runAgentHook(
  adapter: AgentAdapter,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  home?: string,
): HookResult | undefined {
  const hits: Hits = new Map();
  const cwd = typeof payload['cwd'] === 'string' ? payload['cwd'] : process.cwd();
  const event = adapter.parse(payload);

  switch (event.kind) {
    case 'unrecognised':
      return undefined;
    case 'none':
      return { hits };

    case 'failure': {
      try {
        redactDeep(event.error, createRedactor(collectKnownSecrets({ cwd, env, home })), hits);
      } catch {
        return { hits, exitCode: 1, warning: `hushout: this failed ${event.tool} call could not be checked for secrets.` };
      }
      if (hits.size === 0) return { hits };
      const note =
        `hushout WARNING: the error text of this failed ${event.tool} call contained secret values (${summarize(hits)}) that could NOT ` +
        `be redacted, because ${adapter.label} does not let hooks replace it. Do not repeat, quote, store, transmit or use them. Tell the ` +
        'user that these credentials were exposed to the model so they can rotate them.';
      const output = adapter.warnFailure?.(note, payload);
      return output ? { hits, output } : { hits, warning: note, exitCode: 1 };
    }

    case 'write':
      if (event.markers <= 0) return { hits };
      return {
        hits,
        output: adapter.stopWrite(
          `hushout: this ${event.tool} call would write ${event.markers} [REDACTED:...] marker(s) into a file. They stand for real ` +
            'secret values you never saw, so writing them would destroy the real values. Change only the other lines.',
          payload,
        ),
      };

    case 'prompt': {
      const { mode, files, hits: found } = scanPrompt(event.prompt, cwd, env, home);
      const attached = adapter.attachesMentions ? files : [];
      if (mode === 'off' || (found.size === 0 && attached.length === 0)) return { hits };
      const what = [
        found.size ? `what looks like a secret value (${summarize(found)})` : '',
        attached.length ? `an attached secret file (${attached.map((f) => '@' + f).join(', ')})` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      if (mode === 'block') {
        return {
          hits: found,
          output: adapter.blockPrompt(
            `hushout: this prompt was NOT sent, because it contains ${what}. Refer to the value by name instead. ${adapter.label} may ` +
              'still keep the prompt in local history. To allow such prompts, set HUSHOUT_PROMPT_SCAN=warn or off.',
            payload,
          ),
        };
      }
      const note =
        `hushout WARNING: the user's prompt contains ${what}. Do not repeat, quote, store or transmit secret values; refer to them ` +
        'by name. Remind the user that these values were sent to the model and may need rotating.';
      const output = adapter.warnPrompt(note, payload);
      return output ? { hits: found, output } : { hits: found, warning: note, exitCode: 1 };
    }

    case 'output': {
      try {
        const r = createRedactor(collectKnownSecrets({ cwd, env, home }));
        const redacted = adapter.renderOutput ? adapter.renderOutput(event.output, r, hits) : redactDeep(event.output, r, hits);
        if (hits.size === 0) return { hits };
        const note =
          `hushout redacted secret values from this ${event.tool} output (${summarize(hits)}). The call itself ran normally: do not ` +
          'run it again to see the values. The [REDACTED:...] markers are intentional. Refer to these values by variable name; do not ' +
          'try to print, decode or reconstruct them, and never write the markers back into a file.';
        return { hits, output: adapter.replaceOutput(redacted, note, payload) };
      } catch {
        if (env['HUSHOUT_FAIL_OPEN'] === '1') return { hits };
        const msg = '[hushout: output withheld because redaction failed]';
        // A second recursive walk can overflow on the same data, and text is all these agents take.
        if (adapter.renderOutput) return { hits, output: adapter.replaceOutput(msg, msg, payload) };
        return { hits, output: adapter.replaceOutput(withholdDeep(event.output, msg), msg, payload) };
      }
    }
  }
}
