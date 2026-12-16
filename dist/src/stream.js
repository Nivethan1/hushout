/**
 * Redact text that arrives in pieces, passing on as much as possible right away.
 *
 * The whole-text redactor needs to see a secret in one piece, but a pipe can split it anywhere. So text is released only up to a point
 * where no secret can be cut in two:
 * - normally the end of the last complete line, unless a private key, a multi-line known value or a `NAME=` is still open;
 * - after a pause (`idle`), also the finished words of an incomplete line, so that a question such as "Continue? " shows up;
 * - for a very long line, a place where redacting both halves separately gives the same result as redacting them together.
 *
 * Raw text is kept until its line is complete, and released text is never taken back. If later text shows that something released
 * was part of a secret, the rest of that secret is replaced.
 */
import { knownForms } from './redact.js';
const MAX_PENDING = 256 * 1024;
/** Kept back when a long line is cut, so that the cut never falls inside the newest, possibly unfinished, text. */
const MIN_TAIL = 8 * 1024;
const SPLIT = '[REDACTED:split-output]';
/** A key's body starts within this many lines of its BEGIN line (PGP and old PEM keys have a few header lines). */
const KEY_HEADER_LINES = 8;
const KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_BODY = /[A-Za-z0-9+/=]{16}/;
const KEY_END = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
/** A name or keyword whose value may follow on the next line. Mirrors the rules that allow white space before the value. */
const OPEN_NAME = /(?:(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Za-z0-9_]{0,100}["']? ?(?:[:=] ?["']?)?|Basic ?|"auth" ?:? ?"?) ?$/i;
function endsWithOpenName(text) {
    let end = text.length;
    while (end > 0 && /\s/.test(text[end - 1]))
        end--;
    return OPEN_NAME.test(text.slice(Math.max(0, end - 2000), end).replace(/\s+/g, ' ').slice(-300));
}
/** Index just after the last white space before `end`, or 0. */
function afterLastSpace(text, end = text.length) {
    while (end > 0 && !/\s/.test(text[end - 1]))
        end--;
    return end;
}
export class StreamRedactor {
    redactor;
    /** Raw text since the last point where everything before it was finished. */
    pending = '';
    /** Redacted form of the part of `pending` that has been released. */
    sent = '';
    /** How much of `pending` that is. */
    sentEnd = 0;
    inKey = false;
    /** Known values that contain white space, where a line or word end is not the end of the value. */
    spaced;
    tail;
    hits = new Map();
    constructor(redactor, known) {
        this.redactor = redactor;
        const forms = knownForms(known).map((k) => k.value);
        this.spaced = forms.filter((v) => /\s/.test(v));
        this.tail = Math.min(Math.max(MIN_TAIL, forms[0]?.length ?? 0), MAX_PENDING / 2);
    }
    push(text) {
        this.pending += text;
        if (this.inKey && !this.skipKey())
            return '';
        let out = this.finishLines();
        while (this.pending.length > MAX_PENDING)
            out += this.cutLongLine();
        return out;
    }
    /** Nothing arrived for a while: release the finished words of the current line. */
    idle() {
        // Not for very long lines: they are cut soon, and a cut must come after everything already released.
        if (this.inKey || this.pending.length > MAX_PENDING / 4)
            return '';
        const end = afterLastSpace(this.pending);
        return end > 0 && !this.isOpen(this.pending.slice(0, end), true) ? this.release(end) : '';
    }
    end() {
        return this.inKey && !this.skipKey() ? '' : this.finish(this.pending.length);
    }
    /** Inside a key too long to keep: drop text up to its END line. Returns true once that was found. */
    skipKey() {
        const end = [...this.pending.matchAll(KEY_END)][0];
        this.inKey = !end;
        this.pending = end ? this.pending.slice(end.index + end[0].length) : this.pending.slice(-100);
        return !this.inKey;
    }
    /** Start of a private key in `text` that has no END line yet, or -1. Text that only mentions a BEGIN line doesn't count. */
    openKey(text, paused) {
        const begin = [...text.matchAll(KEY_BEGIN)].at(-1);
        if (!begin || [...text.matchAll(KEY_END)].some((e) => e.index > begin.index))
            return -1;
        const lines = text.slice(begin.index + begin[0].length).split('\n', KEY_HEADER_LINES + 1);
        const started = lines.some((l) => KEY_BODY.test(l));
        return started || (!paused && lines.length <= KEY_HEADER_LINES) ? begin.index : -1;
    }
    redact(text, hits = new Map()) {
        return this.redactor.string(text, hits);
    }
    finishLines() {
        const end = Math.max(this.pending.lastIndexOf('\n'), this.pending.lastIndexOf('\r')) + 1;
        return end > 0 && !this.isOpen(this.pending.slice(0, end), false) ? this.finish(end) : '';
    }
    /** Could a secret that starts in `text` continue after it? */
    isOpen(text, paused) {
        if (this.openKey(text, paused) >= 0)
            return true;
        // After a pause a name may be released: its value is recognised later, because the raw line is kept.
        if (!paused && endsWithOpenName(text))
            return true;
        return this.spaced.some((v) => {
            for (let i = text.indexOf(v[0], Math.max(0, text.length - v.length + 1)); i >= 0; i = text.indexOf(v[0], i + 1)) {
                if (v.startsWith(text.slice(i)))
                    return true;
            }
            return false;
        });
    }
    /** Release the redacted form of `pending` up to `end`, without forgetting the raw text. */
    release(end) {
        const clean = this.redact(this.pending.slice(0, end));
        if (!clean.startsWith(this.sent))
            return '';
        const out = clean.slice(this.sent.length);
        this.sent = clean;
        this.sentEnd = end;
        return out;
    }
    /** Release `pending` up to `end` for good. */
    finish(end) {
        const raw = this.pending.slice(0, end);
        const clean = this.redact(raw, this.hits);
        const out = clean.startsWith(this.sent) ? clean.slice(this.sent.length) : SPLIT + this.sharedEnd(clean, raw);
        this.pending = this.pending.slice(end);
        this.sent = '';
        this.sentEnd = 0;
        return out;
    }
    /** The last lines that are the same in the redacted and the raw text, and were not released yet. */
    sharedEnd(clean, raw) {
        const most = Math.min(clean.length, raw.length - this.sentEnd);
        let n = 0;
        while (n < most && clean[clean.length - 1 - n] === raw[raw.length - 1 - n])
            n++;
        const end = clean.slice(clean.length - n);
        const line = end.search(/[\r\n]/);
        return line < 0 ? '' : end.slice(line);
    }
    cutLongLine() {
        const key = this.openKey(this.pending, false);
        if (key > this.sentEnd)
            return this.finish(key);
        if (key >= 0) {
            this.inKey = true;
            this.skipKey();
            return this.drop('private-key', '[REDACTED:private-key]');
        }
        const whole = this.redact(this.pending);
        let at = this.pending.length - this.tail;
        for (let tries = 0; tries < 20; tries++) {
            // Prefer a place between words, and never cut a surrogate pair.
            const space = afterLastSpace(this.pending, at);
            let cut = at - space < this.tail ? space : at;
            if (/[\uD800-\uDBFF]/.test(this.pending[cut - 1] ?? ''))
                cut--;
            if (cut <= this.sentEnd)
                break;
            if (this.redact(this.pending.slice(0, cut)) + this.redact(this.pending.slice(cut)) === whole)
                return this.finish(cut);
            at = cut - 1 - tries * 1024;
        }
        // One secret longer than everything kept, or output made to look like it.
        this.pending = '';
        return this.drop('split-output', SPLIT);
    }
    drop(id, marker) {
        this.sent = '';
        this.sentEnd = 0;
        this.hits.set(id, (this.hits.get(id) ?? 0) + 1);
        return marker;
    }
}
