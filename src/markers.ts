const MARKER_RE = /\[REDACTED:[A-Za-z0-9:_.-]+\]/g;

/** How many [REDACTED:...] markers a text contains. */
export function countMarkers(s: unknown): number {
  return typeof s === 'string' ? (s.match(MARKER_RE)?.length ?? 0) : 0;
}
