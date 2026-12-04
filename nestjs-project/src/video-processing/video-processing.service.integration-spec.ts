import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { readFile } from 'node:fs/promises';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import storageConfig from '../config/storage.config';
import databaseConfig from '../config/database.config';
import {
  createTestDataSource,
  cleanAllTables,
} from '../test/create-test-data-source';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { runCommand } from './media-process.util';
import { VideoProcessingService } from './video-processing.service';

const ALL_ENTITIES = [User, Channel, Video];

describe('VideoProcessingService (integration — real MinIO + ffmpeg)', () => {
  let service: VideoProcessingService;
  let dataSource: DataSource;
  let moduleRef;
  let videoRepository;
  let channelId: string;
  let fixtureBuffer: Buffer;
  let counter = 0;
  const uploadedKeys: string[] = [];

  beforeAll(async () => {
    const workDir = `/tmp/streamtube-processing-${Date.now()}`;
    const fixturePath = `${workDir}/fixture.mp4`;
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
      fixturePath,
    ]);
    fixtureBuffer = await readFile(fixturePath);
    await runCommand('rm', ['-rf', workDir]);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, databaseConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video, Channel, User]),
        StorageModule,
      ],
      providers: [VideoProcessingService],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(VideoProcessingService);
    videoRepository = moduleRef.get(getRepositoryToken(Video));
    dataSource = moduleRef.get(DataSource);
  }, 90000);

  afterAll(async () => {
    await moduleRef.close();

    // best-effort cleanup of uploaded objects
    const config = storageConfig();
    const client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: true,
    });
    for (const key of uploadedKeys) {
      await client
        .send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }))
        .catch(() => undefined);
    }
  }, 60000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    counter += 1;
    const userRepository = dataSource.getRepository(User);
    const channelRepository = dataSource.getRepository(Channel);
    const user = await userRepository.save(
      userRepository.create({
        email: `processing-${counter}@example.com`,
        password: 'hashed-password',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `proc${counter}`,
        nickname: `proc${counter}`,
        user_id: user.id,
      }),
    );
    channelId = channel.id;
  });

  async function seedProcessingVideo(): Promise<Video> {
    const id = crypto.randomUUID();
    const storageKey = `videos/${id}/original.mp4`;
    uploadedKeys.push(storageKey);
    await moduleRef
      .get(StorageService)
      .putObject(storageKey, fixtureBuffer, 'video/mp4');
    return videoRepository.save(
      videoRepository.create({
        id,
        url_id: `prc${String(counter).padStart(3, '0')}${String(Date.now() % 100000).padStart(5, '0')}`,
        channel_id: channelId,
        title: 'Processing test',
        status: VideoStatus.PROCESSING,
        file_name: 'fixture.mp4',
        file_size: fixtureBuffer.length,
        content_type: 'video/mp4',
        storage_key: storageKey,
      }),
    );
  }

  it('processes a real video end to end: metadata, duration, and thumbnail', async () => {
    const video = await seedProcessingVideo();

    await service.process(video.id);

    const reloaded = await videoRepository.findOneBy({ id: video.id });
    expect(reloaded.status).toBe(VideoStatus.READY);
    expect(reloaded.duration_seconds).toBeGreaterThan(1.5);
    expect(reloaded.duration_seconds).toBeLessThan(2.5);
    expect(reloaded.metadata?.format_name).toContain('mp4');
    expect(reloaded.metadata?.video?.codec_name).toBe('h264');
    expect(reloaded.metadata?.audio?.codec_name).toBe('aac');
    expect(reloaded.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);
    expect(reloaded.error_message).toBeNull();

    const thumbnail = await moduleRef
      .get(StorageService)
      .getObject(reloaded.thumbnail_key as string);
    const chunks: Buffer[] = [];
    for await (const chunk of thumbnail.stream) {
      chunks.push(Buffer.from(chunk));
    }
    const thumbnailBuffer = Buffer.concat(chunks);
    expect(thumbnailBuffer.subarray(0, 3)).toEqual(
      Buffer.from([0xff, 0xd8, 0xff]),
    );
    expect(thumbnailBuffer.length).toBeGreaterThan(0);
    uploadedKeys.push(reloaded.thumbnail_key as string);
  }, 60000);

  it('reprocesses a ready video idempotently', async () => {
    const video = await seedProcessingVideo();

    await service.process(video.id);
    await service.process(video.id);

    const reloaded = await videoRepository.findOneBy({ id: video.id });
    expect(reloaded.status).toBe(VideoStatus.READY);
    expect(reloaded.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);
  }, 90000);

  it('propagates failures when the stored object is not a video', async () => {
    const id = crypto.randomUUID();
    const storageKey = `videos/${id}/original.mp4`;
    uploadedKeys.push(storageKey);
    await moduleRef
      .get(StorageService)
      .putObject(storageKey, Buffer.from('this is not a video'), 'video/mp4');
    const video = await videoRepository.save(
      videoRepository.create({
        id,
        url_id: `bad${String(counter).padStart(3, '0')}${String(Date.now() % 100000).padStart(5, '0')}`,
        channel_id: channelId,
        title: 'Corrupt test',
        status: VideoStatus.PROCESSING,
        file_name: 'corrupt.mp4',
        file_size: 19,
        content_type: 'video/mp4',
        storage_key: storageKey,
      }),
    );

    await expect(service.process(video.id)).rejects.toThrow();

    const reloaded = await videoRepository.findOneBy({ id: video.id });
    expect(reloaded.status).toBe(VideoStatus.PROCESSING);
  }, 60000);

  it('marks a video as error with a truncated message', async () => {
    const video = await seedProcessingVideo();

    await service.markAsError(video.id, 'x'.repeat(600));

    const reloaded = await videoRepository.findOneBy({ id: video.id });
    expect(reloaded.status).toBe(VideoStatus.ERROR);
    expect(reloaded.error_message).toHaveLength(500);
  });
});
