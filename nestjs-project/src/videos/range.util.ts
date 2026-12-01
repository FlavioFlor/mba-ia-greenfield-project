export type ParsedRange = { start: number; end: number };

export const UNSATISFIABLE = 'unsatisfiable' as const;

/**
 * Parses a single-range `Range` header per RFC 9110 semantics:
 * - `bytes=start-end` (end clamped to size-1)
 * - `bytes=start-` (to the end of the object)
 * - `bytes=-suffix` (last N bytes)
 *
 * Returns `'unsatisfiable'` for malformed or out-of-bounds ranges so the
 * caller can answer 416. Multi-range requests are not supported (S3
 * itself serves only a single range per GET).
 */
export function parseRangeHeader(
  header: string | undefined,
  size: number,
): ParsedRange | typeof UNSATISFIABLE {
  if (!header) {
    return UNSATISFIABLE;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) {
    return UNSATISFIABLE;
  }
  const [, startRaw, endRaw] = match;

  if (startRaw === '' && endRaw !== '') {
    // bytes=-suffix — the last N bytes
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return UNSATISFIABLE;
    }
    const start = Math.max(size - suffix, 0);
    return { start, end: size - 1 };
  }

  if (startRaw !== '') {
    const start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
      return UNSATISFIABLE;
    }
    const end = endRaw !== '' ? Math.min(Number(endRaw), size - 1) : size - 1;
    if (!Number.isSafeInteger(end) || end < start) {
      return UNSATISFIABLE;
    }
    return { start, end };
  }

  return UNSATISFIABLE;
}
