import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { readFile } from 'node:fs/promises';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { runCommand } from '../src/video-processing/media-process.util';

// The suite runs inside the Compose network — presign client-facing URLs
// on the internal endpoint so redirects are fetchable from the container.
process.env.S3_PUBLIC_ENDPOINT =
  process.env.S3_PUBLIC_ENDPOINT_INTERNAL ?? 'http://storage:9000';

jest.setTimeout(120000);

async function generateTestVideo(): Promise<Buffer> {
  const workDir = `/tmp/streamtube-e2e-${Date.now()}`;
  const path = `${workDir}/fixture.mp4`;
  await runCommand('mkdir', ['-p', workDir]);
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
    path,
  ]);
  const buffer = await readFile(path);
  await runCommand('rm', ['-rf', workDir]);
  return buffer;
}

/** Parses binary response bodies so byte-level assertions work. */
function binaryParser(
  res: import('superagent').Response,
  callback: (err: Error | null, body?: Buffer) => void,
): void {
  const data: Buffer[] = [];
  res.on('data', (chunk: Buffer) => data.push(Buffer.from(chunk)));
  res.on('end', () => callback(null, Buffer.concat(data)));
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let fixtureVideo: Buffer;
  let counter = 0;

  beforeAll(async () => {
    fixtureVideo = await generateTestVideo();

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 120000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    counter += 1;
  });

  async function registerAndLogin(
    email = `videos-e2e-${counter}@example.com`,
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as {
        mailService: { sendConfirmationEmail: unknown };
      }
    ).mailService;
    let capturedToken = '';
    jest
      .spyOn(
        mailServiceInstance as {
          sendConfirmationEmail: (
            email: string,
            name: string,
            token: string,
          ) => Promise<void>;
        },
        'sendConfirmationEmail',
      )
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });
    return res.body.access_token as string;
  }

  async function initiateUpload(token: string): Promise<request.Response> {
    return request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'E2E video',
        file_name: 'e2e.mp4',
        file_size: fixtureVideo.length,
        content_type: 'video/mp4',
      });
  }

  async function uploadFixture(
    token: string,
    videoId: string,
    partsCount: number,
  ): Promise<void> {
    const body = Math.ceil(fixtureVideo.length / partsCount);
    const etags: Array<{ part_number: number; etag: string }> = [];
    for (let partNumber = 1; partNumber <= partsCount; partNumber += 1) {
      const slice = fixtureVideo.subarray(
        (partNumber - 1) * body,
        partNumber === partsCount ? undefined : partNumber * body,
      );
      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/parts`)
        .set('Authorization', `Bearer ${token}`)
        .send({ part_numbers: [partNumber] });
      const url = res.body.urls[0].url as string;
      const put = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(slice),
      });
      expect(put.status).toBe(200);
      etags.push({
        part_number: partNumber,
        etag: put.headers.get('etag') as string,
      });
    }
    const complete = await request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: etags });
    expect(complete.status).toBe(202);
  }

  async function waitForStatus(
    videoId: string,
    status: VideoStatus,
    timeoutMs = 60000,
  ): Promise<Video | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const video = await videoRepository.findOneBy({ id: videoId });
      if (video && video.status === status) {
        return video;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return videoRepository.findOneBy({ id: videoId });
  }

  describe('POST /videos', () => {
    it('pre-registers a draft with a multipart session', async () => {
      const token = await registerAndLogin();

      const res = await initiateUpload(token);

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('draft');
      expect(res.body.upload_id).toBeTruthy();
      expect(res.body.part_size).toBe(16 * 1024 * 1024);
      expect(res.body.parts_count).toBe(1);
      expect(res.body.url_id).toHaveLength(11);
      expect(res.body.storage_key).toBeUndefined();
    });

    it('requires authentication', async () => {
      const res = await request(app.getHttpServer()).post('/videos').send({
        title: 'x',
        file_name: 'x.mp4',
        file_size: 1024,
        content_type: 'video/mp4',
      });
      expect(res.status).toBe(401);
    });

    it('rejects files above 10GB with FILE_TOO_LARGE', async () => {
      const token = await registerAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'too big',
          file_name: 'big.mp4',
          file_size: 10 * 1024 * 1024 * 1024 + 1,
          content_type: 'video/mp4',
        });

      expect(res.status).toBe(413);
      expect(res.body.error).toBe('FILE_TOO_LARGE');
    });

    it('rejects unsupported content types with UNSUPPORTED_MEDIA_TYPE', async () => {
      const token = await registerAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'zip',
          file_name: 'x.zip',
          file_size: 1024,
          content_type: 'application/zip',
        });

      expect(res.status).toBe(415);
      expect(res.body.error).toBe('UNSUPPORTED_MEDIA_TYPE');
    });

    it('rejects invalid bodies with validation errors', async () => {
      const token = await registerAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: '', file_size: -1 });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /videos/:id', () => {
    it('returns the video for its owner and 404 for others', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);
      const videoId = created.body.id as string;

      const owned = await request(app.getHttpServer())
        .get(`/videos/${videoId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(owned.status).toBe(200);
      expect(owned.body.id).toBe(videoId);
      expect(owned.body.status).toBe('draft');

      const otherToken = await registerAndLogin(
        `other-e2e-${counter}@example.com`,
      );
      const other = await request(app.getHttpServer())
        .get(`/videos/${videoId}`)
        .set('Authorization', `Bearer ${otherToken}`);
      expect(other.status).toBe(404);
      expect(other.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('POST /videos/:id/upload/parts and /complete', () => {
    it('signs part URLs for a draft', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);

      const res = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/parts`)
        .set('Authorization', `Bearer ${token}`)
        .send({ part_numbers: [1] });

      expect(res.status).toBe(200);
      expect(res.body.upload_id).toBe(created.body.upload_id);
      expect(res.body.urls).toHaveLength(1);
      expect(res.body.urls[0].part_number).toBe(1);
      expect(res.body.urls[0].url).toContain('X-Amz-Signature');
    });

    it('rejects part signing with 404 for another user video', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);
      const otherToken = await registerAndLogin(
        `part-other-${counter}@example.com`,
      );

      const res = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/parts`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ part_numbers: [1] });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('completes the upload and moves the video to processing', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);

      // single-part upload of the real fixture through presigned URLs
      const sign = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/parts`)
        .set('Authorization', `Bearer ${token}`)
        .send({ part_numbers: [1] });
      const put = await fetch(sign.body.urls[0].url, {
        method: 'PUT',
        body: new Uint8Array(fixtureVideo),
      });
      expect(put.status).toBe(200);

      const res = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          parts: [{ part_number: 1, etag: put.headers.get('etag') as string }],
        });

      expect(res.status).toBe(202);
      expect(res.body.status).toBe('processing');

      const status = await request(app.getHttpServer())
        .get(`/videos/${created.body.id}`)
        .set('Authorization', `Bearer ${token}`);
      expect(status.body.status).toBe('processing');
    });

    it('rejects completion of a non-draft video with INVALID_VIDEO_STATE', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);
      await uploadFixture(token, created.body.id, 1);

      const res = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ part_number: 1, etag: '"etag"' }] });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('INVALID_VIDEO_STATE');
    });

    it('rejects completion with a wrong ETag', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);

      const res = await request(app.getHttpServer())
        .post(`/videos/${created.body.id}/upload/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ part_number: 1, etag: '"not-a-real-etag"' }] });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('UPLOAD_COMPLETION_FAILED');
    });
  });

  describe('full pipeline: upload -> process -> stream -> download -> thumbnail', () => {
    it('processes the video via the real worker and serves it', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);
      const videoId = created.body.id as string;

      // the fixture is smaller than one 16MiB part — upload it in one part
      await uploadFixture(token, videoId, 1);

      // the real worker container consumes the job from Redis
      const ready = await waitForStatus(videoId, VideoStatus.READY);
      expect(ready).not.toBeNull();
      expect(ready?.status).toBe(VideoStatus.READY);
      expect(ready?.duration_seconds).toBeGreaterThan(1.5);
      expect(ready?.duration_seconds).toBeLessThan(2.5);
      expect(ready?.metadata?.video?.codec_name).toBe('h264');
      expect(ready?.thumbnail_key).toBe(`videos/${videoId}/thumbnail.jpg`);

      const urlId = ready?.url_id as string;

      // --- streaming (anonymous) ---
      const full = await request(app.getHttpServer())
        .get(`/videos/${urlId}/stream`)
        .parse(binaryParser);
      expect(full.status).toBe(200);
      expect(full.headers['accept-ranges']).toBe('bytes');
      expect(full.headers['content-length']).toBe(String(fixtureVideo.length));
      expect(full.body).toEqual(fixtureVideo);

      const range = await request(app.getHttpServer())
        .get(`/videos/${urlId}/stream`)
        .set('Range', 'bytes=0-99')
        .parse(binaryParser);
      expect(range.status).toBe(206);
      expect(range.headers['content-range']).toBe(
        `bytes 0-99/${fixtureVideo.length}`,
      );
      expect(range.headers['content-length']).toBe('100');
      expect(range.body).toEqual(fixtureVideo.subarray(0, 100));

      const suffix = await request(app.getHttpServer())
        .get(`/videos/${urlId}/stream`)
        .set('Range', `bytes=-64`)
        .parse(binaryParser);
      expect(suffix.status).toBe(206);
      expect(suffix.body).toEqual(
        fixtureVideo.subarray(fixtureVideo.length - 64),
      );

      const invalid = await request(app.getHttpServer())
        .get(`/videos/${urlId}/stream`)
        .set('Range', `bytes=${fixtureVideo.length + 100}-`);
      expect(invalid.status).toBe(416);
      expect(invalid.body.error).toBe('INVALID_RANGE');

      // --- download (anonymous) ---
      const download = await request(app.getHttpServer())
        .get(`/videos/${urlId}/download`)
        .redirects(0);
      expect(download.status).toBe(302);
      const location = download.headers.location;
      expect(location).toContain('X-Amz-Signature');
      expect(location).toContain('response-content-disposition');

      const downloaded = await fetch(location);
      expect(downloaded.status).toBe(200);
      expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(fixtureVideo);
      expect(
        (downloaded.headers.get('content-disposition') ?? '').includes(
          'attachment',
        ),
      ).toBe(true);

      // --- thumbnail (anonymous) ---
      const thumbnail = await request(app.getHttpServer())
        .get(`/videos/${urlId}/thumbnail`)
        .parse(binaryParser);
      expect(thumbnail.status).toBe(200);
      expect(thumbnail.headers['content-type']).toBe('image/jpeg');
      expect(thumbnail.body.subarray(0, 3)).toEqual(
        Buffer.from([0xff, 0xd8, 0xff]),
      );
    }, 180000);
  });

  describe('public routes only expose ready videos', () => {
    it('hides draft videos from stream, download, and thumbnail', async () => {
      const token = await registerAndLogin();
      const created = await initiateUpload(token);

      const draft = await videoRepository.findOneBy({
        id: created.body.id,
      });
      const urlId = draft?.url_id as string;

      const stream = await request(app.getHttpServer()).get(
        `/videos/${urlId}/stream`,
      );
      expect(stream.status).toBe(404);
      expect(stream.body.error).toBe('VIDEO_NOT_FOUND');

      const download = await request(app.getHttpServer())
        .get(`/videos/${urlId}/download`)
        .redirects(0);
      expect(download.status).toBe(404);

      const thumbnail = await request(app.getHttpServer()).get(
        `/videos/${urlId}/thumbnail`,
      );
      expect(thumbnail.status).toBe(404);
    });

    it('answers 404 for unknown url ids', async () => {
      const res = await request(app.getHttpServer()).get(
        '/videos/missing0001/stream',
      );
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });
});
