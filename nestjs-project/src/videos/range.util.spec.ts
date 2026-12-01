import { parseRangeHeader, UNSATISFIABLE } from './range.util';

describe('range.util', () => {
  describe('parseRangeHeader', () => {
    const SIZE = 1000;

    it('parses an explicit start and end', () => {
      expect(parseRangeHeader('bytes=0-99', SIZE)).toEqual({
        start: 0,
        end: 99,
      });
      expect(parseRangeHeader('bytes=500-999', SIZE)).toEqual({
        start: 500,
        end: 999,
      });
    });

    it('clamps the end to the last byte', () => {
      expect(parseRangeHeader('bytes=0-999999', SIZE)).toEqual({
        start: 0,
        end: 999,
      });
    });

    it('parses an open-ended range', () => {
      expect(parseRangeHeader('bytes=100-', SIZE)).toEqual({
        start: 100,
        end: 999,
      });
    });

    it('parses a suffix range', () => {
      expect(parseRangeHeader('bytes=-100', SIZE)).toEqual({
        start: 900,
        end: 999,
      });
    });

    it('parses a suffix larger than the object', () => {
      expect(parseRangeHeader('bytes=-5000', SIZE)).toEqual({
        start: 0,
        end: 999,
      });
    });

    it('rejects a start at or beyond the object size', () => {
      expect(parseRangeHeader('bytes=1000-', SIZE)).toBe(UNSATISFIABLE);
      expect(parseRangeHeader('bytes=5000-6000', SIZE)).toBe(UNSATISFIABLE);
    });

    it('rejects an inverted range', () => {
      expect(parseRangeHeader('bytes=500-100', SIZE)).toBe(UNSATISFIABLE);
    });

    it('rejects malformed headers', () => {
      expect(parseRangeHeader('bytes=abc', SIZE)).toBe(UNSATISFIABLE);
      expect(parseRangeHeader('bytes=', SIZE)).toBe(UNSATISFIABLE);
      expect(parseRangeHeader('bytes=-', SIZE)).toBe(UNSATISFIABLE);
      expect(parseRangeHeader('chunks=0-10', SIZE)).toBe(UNSATISFIABLE);
      expect(parseRangeHeader(undefined, SIZE)).toBe(UNSATISFIABLE);
    });

    it('rejects a zero suffix', () => {
      expect(parseRangeHeader('bytes=-0', SIZE)).toBe(UNSATISFIABLE);
    });
  });
});
