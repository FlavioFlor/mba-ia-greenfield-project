import type { ValueTransformer } from 'typeorm';

/**
 * PostgreSQL returns `bigint` columns as strings (to avoid precision loss
 * beyond Number.MAX_SAFE_INTEGER). Video file sizes are capped at 10 GiB,
 * well within safe integer range, so converting to `number` on read is
 * lossless — and keeps the domain working with plain numbers.
 */
export const fileSizeTransformer: ValueTransformer = {
  to(value?: number): number | undefined {
    return value;
  },
  from(value?: string | number): number | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    return Number(value);
  },
};
