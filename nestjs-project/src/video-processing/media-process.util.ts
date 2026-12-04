import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VideoMetadata } from '../videos/video.types';

const DEFAULT_TIMEOUT_MS = 120_000;

export class MediaProcessError extends Error {
  constructor(
    command: string,
    public readonly stderr: string,
  ) {
    super(
      `${command} failed: ${stderr.split('\n').slice(-3).join(' ').trim()}`,
    );
    this.name = MediaProcessError.name;
  }
}

/**
 * Spawns a command without a shell, collects stdout, and rejects with
 * stderr on non-zero exit. The child is killed on timeout (SIGTERM,
 * escalating to SIGKILL) so a hung ffmpeg cannot stall a job forever.
 * Argument arrays (never string interpolation) keep the invocation
 * injection-safe.
 */
export function runCommand(
  command: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timeout = setTimeout(() => {
      settled = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      reject(
        new MediaProcessError(
          command,
          `timed out after ${timeoutMs}ms (killed)`,
        ),
      );
    }, timeoutMs);
    timeout.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new MediaProcessError(command, stderr));
      }
    });
  });
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    format_name?: string;
    duration?: string;
    bit_rate?: string;
  };
}

/**
 * Extracts duration and distilled metadata via `ffprobe`. The input can be
 * an HTTP(S) URL (presigned storage URL) — ffprobe's http demuxer issues
 * ranged reads and seeks on its own, so only the bytes needed to parse the
 * container are transferred.
 */
export async function probeVideo(
  input: string,
): Promise<{ durationSeconds: number; metadata: VideoMetadata }> {
  const stdout = await runCommand('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    input,
  ]);

  const parsed = JSON.parse(stdout) as FfprobeOutput;

  const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');

  const durationSeconds = Number(parsed.format?.duration ?? 0);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new MediaProcessError(
      'ffprobe',
      `could not determine duration for input (format.duration missing or invalid: ${parsed.format?.duration})`,
    );
  }

  const metadata: VideoMetadata = {
    format_name: parsed.format?.format_name ?? 'unknown',
    ...(parsed.format?.bit_rate
      ? { bit_rate: Number(parsed.format.bit_rate) }
      : {}),
    ...(videoStream
      ? {
          video: {
            codec_name: videoStream.codec_name ?? 'unknown',
            width: videoStream.width ?? 0,
            height: videoStream.height ?? 0,
            ...(videoStream.r_frame_rate
              ? { r_frame_rate: videoStream.r_frame_rate }
              : {}),
          },
        }
      : {}),
    ...(audioStream
      ? {
          audio: {
            codec_name: audioStream.codec_name ?? 'unknown',
            ...(audioStream.sample_rate
              ? { sample_rate: Number(audioStream.sample_rate) }
              : {}),
            ...(audioStream.channels !== undefined
              ? { channels: audioStream.channels }
              : {}),
          },
        }
      : {}),
  };

  return { durationSeconds, metadata };
}

/**
 * Extracts a single frame at ~1 second (dodges common black intro frames)
 * as a 640px-wide JPEG (aspect preserved, even height). Input seeking
 * (`-ss` before `-i`) reads only what is needed even over HTTP.
 * Returns the JPEG buffer; the temp file is always removed.
 */
export async function extractThumbnail(input: string): Promise<Buffer> {
  const workDir = await mkdtemp(join(tmpdir(), 'streamtube-thumb-'));
  const outputPath = join(workDir, 'thumbnail.jpg');
  try {
    await runCommand('ffmpeg', [
      '-y',
      '-ss',
      '1',
      '-i',
      input,
      '-frames:v',
      '1',
      '-vf',
      'scale=640:-2',
      '-q:v',
      '2',
      outputPath,
    ]);
    return await readFile(outputPath);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
