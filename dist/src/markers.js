const MARKER_RE = /\[REDACTED:[A-Za-z0-9:_.-]+\]/g;
export function markers(text) {
    return text.match(MARKER_RE) ?? [];
}
/** How many [REDACTED:...] markers a text contains. */
export function countMarkers(s) {
    return typeof s === 'string' ? markers(s).length : 0;
}
