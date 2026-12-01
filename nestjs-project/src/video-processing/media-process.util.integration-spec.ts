import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runCommand, extractThumbnail, probeVideo } from './media-process.util';

describe('media-process.util (integration — real ffmpeg/ffprobe)', () => {
  let fixturePath: string;
  let workDir: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'streamtube-media-'));
    fixturePath = join(workDir, 'fixture.mp4');

    // Generate a small real H.264/AAC MP4 (2s test source).
    await runCommand('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      fixturePath,
    ]);
  }, 60000);

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('probes duration and distilled metadata from a real video', async () => {
    const { durationSeconds, metadata } = await probeVideo(fixturePath);

    expect(durationSeconds).toBeGreaterThan(1.5);
    expect(durationSeconds).toBeLessThan(2.5);
    expect(metadata.format_name).toContain('mp4');
    expect(metadata.video?.codec_name).toBe('h264');
    expect(metadata.video?.width).toBe(320);
    expect(metadata.video?.height).toBe(240);
    expect(metadata.audio?.codec_name).toBe('aac');
  });

  it('extracts a non-empty JPEG thumbnail of a single frame', async () => {
    const buffer = await extractThumbnail(fixturePath);

    expect(buffer.length).toBeGreaterThan(0);
    // JPEG magic bytes (FFD8FF)
    expect(buffer.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });

  it('probes over an HTTP URL served from local disk', async () => {
    // Simulates the worker input path (presigned URL) without MinIO:
    // ffprobe/ffmpeg read via the http(s) demuxer against a local server.
    const payload = await readFile(fixturePath);
    const server = createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        const [start, end] = range.replace('bytes=', '').split('-');
        const from = Number(start);
        const to = end ? Number(end) : payload.length - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${from}-${to}/${payload.length}`,
          'Content-Length': to - from + 1,
          'Accept-Ranges': 'bytes',
          'Content-Type': 'video/mp4',
        });
        res.end(payload.subarray(from, to + 1));
      } else {
        res.writeHead(200, {
          'Content-Length': payload.length,
          'Accept-Ranges': 'bytes',
          'Content-Type': 'video/mp4',
        });
        res.end(payload);
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const { durationSeconds } = await probeVideo(
        `http://127.0.0.1:${port}/fixture.mp4`,
      );
      expect(durationSeconds).toBeGreaterThan(1.5);

      const thumbnail = await extractThumbnail(
        `http://127.0.0.1:${port}/fixture.mp4`,
      );
      expect(thumbnail.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('writes the fixture as a valid file (sanity)', async () => {
    const payload = await readFile(fixturePath);
    expect(payload.length).toBeGreaterThan(1000);
    // sanity for the helper used by other specs
    const copyPath = join(workDir, 'copy.mp4');
    await writeFile(copyPath, payload);
    const { durationSeconds } = await probeVideo(copyPath);
    expect(durationSeconds).toBeGreaterThan(1.5);
  });
});
