/**
 * Distilled ffprobe metadata persisted on the video row (`metadata` jsonb).
 * Produced by the video worker (ffprobe) and consumed by the API responses.
 */
export interface VideoMetadata {
  format_name: string;
  bit_rate?: number;
  video?: {
    codec_name: string;
    width: number;
    height: number;
    r_frame_rate?: string;
  };
  audio?: {
    codec_name: string;
    sample_rate?: number;
    channels?: number;
  };
}
