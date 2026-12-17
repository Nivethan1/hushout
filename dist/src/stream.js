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
import { knownForms, withoutColors } from './redact.js';
const MAX_PENDING = 256 * 1024;
/** Kept back when a long line is cut, so that the cut never falls inside the newest, possibly unfinished, text. */
const MIN_TAIL = 8 * 1024;
const SPLIT = '[REDACTED:split-output]';
/** This many lines in a row that don't look like part of a key mean that its BEGIN line was only mentioned, or that the key broke off. */
const NOT_KEY_LINES = 8;
const KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
/** A line of a key: only base64, or (with a prefix such as a time stamp) a long base64 run. A digit or + tells it from a path. */
const KEY_LINE = /^\s*[A-Za-z0-9+/=]+\s*$|(?=[A-Za-z/=]{0,200}[0-9+])[A-Za-z0-9+/=]{16}/;
/** Lines that say nothing either way: blank ones and the headers of PGP and old PEM keys. */
const KEY_HEADER = /^\s*$|^(?:.{0,60}\s)?(?:Version|Comment|Hash|Charset|MessageID|Proc-Type|DEK-Info):/;
/** Line ends, also written as a literal \n, as in JSON and .env files. */
const LINE_END = /\r\n?|\n|(?:\\r)?\\n/;
const KEY_END = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
/** A name or keyword whose value may follow on the next line. Mirrors the rules that allow white space before the value. */
const OPEN_NAME = /(?:(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|_PAT)[A-Za-z0-9_]{0,100}(?:\\{0,3}["'])? ?(?:[:=] ?(?:\\{0,3}["'])?)?|(?:Basic|Bearer) ?|(?:api-?key|-token)["']? ?: ?["']?|"auth" ?:? ?"?) ?$/i;
/** A secret without white space that may still be unfinished at the end of the text, however long it is already. */
const OPEN_WORD = /(?:(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2}|(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]*:[^\s@'"/]*@?|\bBearer[ \t]+[\w.~+/=-]*|(?:\bBasic\s+|"auth"\s*:\s*")[A-Za-z0-9+/]*)$/i;
/** The value of a secret name, still too short to be recognised, or a quoted password that only lacks its closing quote. */
const OPEN_VALUE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|_PAT)[A-Za-z0-9_]{0,100}(?:\\{0,3}["'])?\s{0,8}[:=]\s{0,8}(?:\\{0,3}["'])?[^"'\s\\]{1,256}$/i;
/** Where a word that is being dropped ends at the latest: after it, another secret may begin. */
const WORD_END = /[\s"'`,;|<>(){}[\]]|-----BEGIN /;
/** How many of the last lines in a row don't look like part of a key, given the count before them. */
function notKeyLines(lines, count = 0) {
    for (const l of lines)
        count = KEY_LINE.test(l) ? 0 : KEY_HEADER.test(l) ? count : count + 1;
    return count;
}
function endsWithOpenName(text) {
    text = withoutColors(text);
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
    /** Dropping text: the rest of a key, up to its END line, or the rest of a word. */
    skipping;
    notKey = 0;
    /** Known values that contain white space, where a line or word end is not the end of the value. */
    spaced;
    forms;
    tail;
    hits = new Map();
    constructor(redactor, known) {
        this.redactor = redactor;
        const forms = knownForms(known).map((k) => k.value);
        this.forms = forms;
        this.spaced = forms.filter((v) => /\s/.test(v));
        this.tail = Math.min(Math.max(MIN_TAIL, forms[0]?.length ?? 0), MAX_PENDING / 2);
    }
    push(text) {
        this.pending += text;
        if (this.skipping && !this.skip())
            return '';
        // Without a line end nothing new can be finished, so don't look at all of it again.
        let out = /[\r\n]/.test(text) ? this.finishLines() : '';
        while (this.pending.length > MAX_PENDING)
            out += this.cutLongLine();
        return out;
    }
    /** Nothing arrived for a while: release the finished words of the current line. */
    idle() {
        // Not for very long lines: they are cut soon, and a cut must come after everything already released.
        if (this.skipping || this.pending.length > MAX_PENDING / 4)
            return '';
        const end = afterLastSpace(this.pending);
        return end > 0 && !this.isOpen(this.pending.slice(0, end)) ? this.release(end) : '';
    }
    /**
     * The command has ended but its output is still open, because it left a program running. Release the unfinished last word too
     * ("3 tests failed", without a line end), unless it looks like the beginning of something secret. The raw text is kept, as in `idle`.
     */
    flush() {
        const text = this.pending;
        if (this.skipping || !text || text.length > MAX_PENDING / 4 || this.isOpen(text))
            return '';
        const visible = withoutColors(text);
        if (/\x1b(?:\[[0-9;:]*)?$/.test(text) || OPEN_WORD.test(visible) || OPEN_VALUE.test(visible))
            return '';
        const start = (v) => {
            for (let n = Math.min(v.length - 1, text.length); n >= 4; n--)
                if (text.endsWith(v.slice(0, n)))
                    return true;
            return false;
        };
        return this.forms.some(start) ? '' : this.release(text.length);
    }
    end() {
        return this.skipping && !this.skip() ? '' : this.finish(this.pending.length);
    }
    /** Drop text until the key or word being skipped ends. Returns true once it has. */
    skip() {
        const text = this.pending;
        if (this.skipping === 'word') {
            const end = text.search(WORD_END);
            this.pending = text.slice(end < 0 ? -10 : end); // -10: the marker itself may arrive in pieces
            if (end >= 0)
                this.skipping = undefined;
            return end >= 0;
        }
        const end = [...text.matchAll(KEY_END)][0];
        const lines = text.split(LINE_END);
        const last = lines.pop();
        this.notKey = notKeyLines(lines, this.notKey);
        if (end || this.notKey >= NOT_KEY_LINES)
            this.skipping = undefined;
        this.pending = end ? text.slice(end.index + end[0].length) : last.length > 1000 ? last.slice(-100) : last;
        return !this.skipping;
    }
    /**
     * Start of a private key in `text` that has no END line yet, or -1. Text that only mentions a BEGIN line doesn't count for long:
     * after a pause a key must have shown a body line, and lines that don't belong to a key end it.
     */
    openKey(text, paused) {
        const begin = [...text.matchAll(KEY_BEGIN)].at(-1);
        if (!begin || [...text.matchAll(KEY_END)].some((e) => e.index > begin.index))
            return -1;
        const lines = text.slice(begin.index + begin[0].length).split(LINE_END);
        if (paused && !lines.some((l) => KEY_LINE.test(l)))
            return -1;
        const last = lines.pop(); // not complete yet, so it can only speak for a key
        return KEY_LINE.test(last) || notKeyLines(lines) < NOT_KEY_LINES ? begin.index : -1;
    }
    redact(text, hits = new Map()) {
        return this.redactor.string(text, hits);
    }
    /** Release the complete lines, up to the first one that something still open starts on. */
    finishLines() {
        const end = Math.max(this.pending.lastIndexOf('\n'), this.pending.lastIndexOf('\r')) + 1;
        const text = this.pending.slice(0, end);
        const key = this.openKey(text, false);
        let cut = key < 0 ? end : key; // no secret reaches across a BEGIN line
        if (this.inSpacedValue(text.slice(0, cut)))
            return '';
        if (endsWithOpenName(text.slice(0, cut))) {
            // The value may be on the next line. Keep the line with the name, if it can be separated from the lines before it.
            const line = text.lastIndexOf('\n', text.slice(0, cut).trimEnd().length - 1) + 1;
            const [before, after] = [text.slice(0, line), text.slice(line, cut)];
            if (/^\s*["']?\s*[:=]/.test(after) || this.inSpacedValue(before))
                return '';
            if (this.redact(before) + this.redact(after) !== this.redact(text.slice(0, cut)))
                return '';
            cut = line;
        }
        return cut > 0 && cut >= this.sentEnd ? this.finish(cut) : '';
    }
    /** Could a secret that starts in `text` continue after a pause? A name may be released: the raw line is kept for its value. */
    isOpen(text) {
        return this.openKey(text, true) >= 0 || this.inSpacedValue(text);
    }
    inSpacedValue(text) {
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
        if (key > 0 && key >= this.sentEnd)
            return this.finish(key);
        if (key >= 0) {
            this.skipping = 'key';
            this.notKey = 0;
            this.skip();
            return this.drop('private-key', '[REDACTED:private-key]');
        }
        const word = OPEN_WORD.exec(this.pending)?.index ?? this.pending.length;
        if (this.pending.length - word > this.tail) {
            if (word > 0 && word >= this.sentEnd)
                return this.finish(word);
            this.pending = this.pending.slice(-10); // a BEGIN marker may have arrived in part
            this.skipping = 'word';
            return this.drop('split-output', SPLIT);
        }
        const whole = this.redact(this.pending);
        const splits = (cut) => this.redact(this.pending.slice(0, cut)) + this.redact(this.pending.slice(cut)) === whole;
        const keyEnd = [...this.pending.matchAll(KEY_END)].at(-1);
        const afterKey = keyEnd ? keyEnd.index + keyEnd[0].length : 0;
        if (afterKey > this.sentEnd && splits(afterKey))
            return this.finish(afterKey);
        let at = this.pending.length - this.tail;
        for (let tries = 0; tries < 20; tries++) {
            // Prefer a place between words, and never cut a surrogate pair.
            const space = afterLastSpace(this.pending, at);
            let cut = at - space < this.tail ? space : at;
            if (/[\uD800-\uDBFF]/.test(this.pending[cut - 1] ?? ''))
                cut--;
            if (cut <= this.sentEnd)
                break;
            if (splits(cut))
                return this.finish(cut);
            at = cut - 1 - tries * 1024;
        }
        // One secret reaches far into the part that is kept. Cut where it ends, unless another one has begun there.
        let cut = this.pending.length - this.tail;
        for (let tries = 0; tries < 20; tries++) {
            const next = this.pending.slice(cut).search(WORD_END);
            if (next < 0 || (cut += next) > word)
                break;
            const before = this.pending.slice(0, cut);
            if (cut > this.sentEnd && !endsWithOpenName(before) && !this.inSpacedValue(this.pending) && splits(cut))
                return this.finish(cut);
            cut++;
        }
        // One secret longer than everything kept, or output made to look like it.
        this.pending = this.pending.slice(-10);
        this.skipping = 'word';
        return this.drop('split-output', SPLIT);
    }
    drop(id, marker) {
        this.sent = '';
        this.sentEnd = 0;
        this.hits.set(id, (this.hits.get(id) ?? 0) + 1);
        return marker;
    }
}
