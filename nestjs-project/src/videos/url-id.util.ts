import { customAlphabet } from 'nanoid';

/**
 * 11 alphanumeric characters (~65.5 bits of entropy) — the same magnitude
 * YouTube uses for billions of video ids. The `url_id` column has a UNIQUE
 * constraint, so the astronomically rare collision is handled by the
 * caller regenerating (see VideosService).
 *
 * nanoid is pinned to v3 — the last CommonJS release. nanoid >= 5 is
 * ESM-only and incompatible with this project's CJS compilation.
 */
const ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const VIDEO_URL_ID_LENGTH = 11;

const generateId = customAlphabet(ALPHABET, VIDEO_URL_ID_LENGTH);

export function generateVideoUrlId(): string {
  return generateId();
}
