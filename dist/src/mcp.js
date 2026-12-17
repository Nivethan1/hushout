import { isRecord } from './agents/identify.js';
import { mapFields } from './redact.js';
import { isCodeReference } from './rules.js';
// Only explicit credential names. Leave paging tokens, identifiers and code references alone.
const CREDENTIAL_FIELD = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|aws[_-]?secret[_-]?access[_-]?key)$/i;
const OPAQUE_VALUE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_+.~\/=-]{12,}$/;
// MCP can send the same value both in structuredContent and in a human-readable
// text block. Discover credentials before rendering any sibling, regardless of order.
function credentials(output) {
    const values = new Set();
    let total = 0;
    function visit(value, depth) {
        if (!value || typeof value !== 'object')
            return;
        if (depth > 128)
            throw new Error('structured response too deep');
        if (Array.isArray(value)) {
            for (const child of value)
                visit(child, depth + 1);
            return;
        }
        for (const [k, v] of Object.entries(value)) {
            if (typeof v !== 'string')
                visit(v, depth + 1);
            else if (CREDENTIAL_FIELD.test(k) && OPAQUE_VALUE.test(v) && !isCodeReference(v) && !values.has(v)) {
                total += v.length;
                if (values.size >= 128 || total > 65536)
                    throw new Error('too many credential values');
                values.add(v);
            }
        }
    }
    visit(output, 1);
    return [...values].sort((a, b) => b.length - a.length);
}
export function redactStructuredOutput(output, r, hits) {
    if (typeof output === 'string')
        return r.string(output, hits);
    const values = credentials(output);
    function clean(text) {
        // A shorter match inside a credential must not reveal the remainder of the field.
        if (values.includes(text)) {
            hits.set('credential-field', (hits.get('credential-field') ?? 0) + 1);
            return '[REDACTED:credential-field]';
        }
        // Copies of credential values first: if a rule rewrote part of a copy first, the rest would no longer match and would leak.
        let pieces = [text];
        let copies = 0;
        for (const value of values) {
            pieces = pieces.flatMap((piece) => {
                if (piece === null || !piece.includes(value))
                    return [piece];
                const split = piece.split(value);
                copies += split.length - 1;
                return split.flatMap((part, i) => (i ? [null, part] : [part]));
            });
        }
        if (copies)
            hits.set('credential-field', (hits.get('credential-field') ?? 0) + copies);
        return pieces.map((piece) => (piece === null ? '[REDACTED:credential-field]' : r.string(piece, hits))).join('');
    }
    return JSON.stringify(output, (_, value) => {
        if (isRecord(value))
            return mapFields(value, clean, (_, v) => v);
        return typeof value === 'string' ? clean(value) : value;
    });
}
// For servers we control. Filter a single text tool result before giving it to
// the MCP SDK. Never process a JSON-RPC envelope or transport stream as text.
export function redactMcpResult(text, r, hits) {
    try {
        const result = JSON.parse(text, (_, value) => {
            if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
                throw new Error();
            }
            return value;
        });
        if (!isRecord(result) || Object.keys(result).some(k => !['content', 'structuredContent', 'isError'].includes(k)) ||
            !Array.isArray(result['content']) ||
            !result['content'].every(v => isRecord(v) && v['type'] === 'text' && typeof v['text'] === 'string') ||
            ('structuredContent' in result && !isRecord(result['structuredContent'])) ||
            ('isError' in result && typeof result['isError'] !== 'boolean'))
            throw new Error();
        const rendered = redactStructuredOutput(result, r, hits);
        // A known value can equal a structural property name. Do not return a broken result.
        const out = JSON.parse(rendered);
        if (!Array.isArray(out.content) || Object.keys(result).some(k => !Object.hasOwn(out, k)))
            throw new Error();
        return rendered;
    }
    catch {
        throw new Error('withheld MCP result: expected a supported text tool result that can be safely processed');
    }
}
