/**
 * Phase 03 upload and processing constants (phase-03-videos/TD-02, TD-10).
 */

/** Maximum accepted upload size: 10 GiB. */
export const VIDEO_MAX_FILE_SIZE = 10 * 1024 * 1024 * 1024;

/** Multipart part size: 16 MiB — 640 parts for a 10 GiB upload (S3 allows up to 10,000). */
export const VIDEO_PART_SIZE = 16 * 1024 * 1024;

/** S3/browsers allow part numbers 1–10000. */
export const MAX_PART_NUMBER = 10000;

/** Maximum number of part URLs presigned per request. */
export const MAX_PARTS_PER_SIGNING_BATCH = 128;

/** Whitelisted video content types mapped to the storage key extension. The extension is always derived here — never from the client's file name. */
export const ALLOWED_VIDEO_CONTENT_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

/** BullMQ queue consumed by the video worker. */
export const VIDEO_PROCESSING_QUEUE = 'video-processing';

/** Job name for video processing. */
export const VIDEO_PROCESSING_JOB_NAME = 'process';

/** Retry policy for processing jobs (phase-03-videos/TD-10). */
export const VIDEO_PROCESSING_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 5000 },
  removeOnComplete: true,
  removeOnFail: false,
};
