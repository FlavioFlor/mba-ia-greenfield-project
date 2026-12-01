import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource } from 'typeorm';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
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
import {
  InvalidVideoStateException,
  UploadCompletionFailedException,
} from '../common/exceptions/domain.exception';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import {
  VIDEO_PROCESSING_JOB_NAME,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';

const ALL_ENTITIES = [User, Channel, Video];

const FIVE_MB = 5 * 1024 * 1024;

function makeBuffer(size: number, seed: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) {
    buffer.writeUInt32BE((i * seed) >>> 0, i);
  }
  return buffer;
}

describe('VideosService (integration — real DB + MinIO)', () => {
  let service: VideosService;
  let dataSource: DataSource;
  let moduleRef;
  let videoRepository;
  let userRepository;
  let channelRepository;
  let storage: StorageService;
  let queueAdd: jest.Mock;
  let rawClient: S3Client;
  let bucket: string;
  let userId: string;
  let counter = 0;

  beforeAll(async () => {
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
      providers: [
        VideosService,
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: { add: jest.fn(async () => ({ id: 'job-1' })) },
        },
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(VideosService);
    storage = moduleRef.get(StorageService);
    videoRepository = moduleRef.get(getRepositoryToken(Video));
    userRepository = moduleRef.get(getRepositoryToken(User));
    channelRepository = moduleRef.get(getRepositoryToken(Channel));
    dataSource = moduleRef.get(DataSource);
    queueAdd = moduleRef.get(getQueueToken(VIDEO_PROCESSING_QUEUE)).add;

    const config = storageConfig();
    bucket = config.bucket;
    rawClient = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: true,
    });
  }, 60000);

  afterAll(async () => {
    // best-effort cleanup: abort dangling multipart sessions, remove objects
    const uploads = await rawClient
      .send(new ListMultipartUploadsCommand({ Bucket: bucket }))
      .catch(() => undefined);
    for (const upload of uploads?.Uploads ?? []) {
      await rawClient
        .send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: upload.Key as string,
            UploadId: upload.UploadId as string,
          }),
        )
        .catch(() => undefined);
    }
    const objects = await rawClient
      .send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: 'videos/',
        }),
      )
      .catch(() => undefined);
    for (const object of objects?.Contents ?? []) {
      await rawClient
        .send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: object.Key as string,
          }),
        )
        .catch(() => undefined);
    }
    await moduleRef.close();
  }, 60000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    queueAdd.mockClear();
    counter += 1;
    const user = await userRepository.save(
      userRepository.create({
        email: `videos-${counter}@example.com`,
        password: 'hashed-password',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `videos${counter}`,
        nickname: `videos${counter}`,
        user_id: user.id,
      }),
    );
    userId = user.id;
    void channel;
  });

  function dto(overrides: Partial<InitiateUploadDto> = {}): InitiateUploadDto {
    return {
      title: 'Integration video',
      file_name: 'video.mp4',
      file_size: FIVE_MB + 1024,
      content_type: 'video/mp4',
      ...overrides,
    };
  }

  describe('initiateUpload', () => {
    it('persists a draft with a live multipart session in MinIO', async () => {
      const video = await service.initiateUpload(userId, dto());

      expect(video.status).toBe(VideoStatus.DRAFT);
      expect(video.upload_id).toBeTruthy();
      expect(video.url_id).toHaveLength(11);
      expect(video.storage_key).toBe(`videos/${video.id}/original.mp4`);
      expect(video.channel_id).toBeTruthy();
    });

    it('compensates by removing the row when storage is unreachable', async () => {
      const createSession = jest
        .spyOn(storage, 'createMultipartUpload')
        .mockRejectedValueOnce(new Error('storage down'));

      await expect(service.initiateUpload(userId, dto())).rejects.toThrow(
        'storage down',
      );
      createSession.mockRestore();

      const videos = await videoRepository.find();
      expect(videos).toHaveLength(0);
    });
  });

  describe('full multipart flow through the service', () => {
    it('signs part URLs, accepts a real part PUT, completes, and flips to processing with a queued job', async () => {
      const video = await service.initiateUpload(userId, dto());

      const { urls } = await service.presignUploadParts(userId, video.id, {
        part_numbers: [1],
      });
      expect(urls).toHaveLength(1);

      // Upload the single part directly to MinIO via the presigned URL
      // (the browser's role in the real flow).
      const part = makeBuffer(FIVE_MB + 1024, 42);
      const response = await fetch(urls[0].url, {
        method: 'PUT',
        body: new Uint8Array(part),
      });
      expect(response.status).toBe(200);
      const etag = response.headers.get('etag') as string;

      const result = await service.completeUpload(userId, video.id, {
        parts: [{ part_number: 1, etag }],
      });

      expect(result.status).toBe(VideoStatus.PROCESSING);

      const reloaded = await videoRepository.findOneBy({ id: video.id });
      expect(reloaded.status).toBe(VideoStatus.PROCESSING);
      expect(reloaded.upload_id).toBeNull();

      // the object exists in storage with the uploaded bytes
      const object = await storage.getObject(video.storage_key);
      const chunks: Buffer[] = [];
      for await (const chunk of object.stream) {
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks)).toEqual(part);

      // the processing job was enqueued with the retry policy
      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(queueAdd).toHaveBeenCalledWith(
        VIDEO_PROCESSING_JOB_NAME,
        { videoId: video.id },
        expect.objectContaining({ attempts: 3 }),
      );
    });

    it('rejects completing twice with INVALID_VIDEO_STATE', async () => {
      const video = await service.initiateUpload(userId, dto());
      const { urls } = await service.presignUploadParts(userId, video.id, {
        part_numbers: [1],
      });
      const part = makeBuffer(FIVE_MB + 512, 7);
      const response = await fetch(urls[0].url, {
        method: 'PUT',
        body: new Uint8Array(part),
      });
      const etag = response.headers.get('etag') as string;

      await service.completeUpload(userId, video.id, {
        parts: [{ part_number: 1, etag }],
      });

      await expect(
        service.completeUpload(userId, video.id, {
          parts: [{ part_number: 1, etag }],
        }),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
    });

    it('rejects completion with a wrong ETag', async () => {
      const video = await service.initiateUpload(userId, dto());

      await expect(
        service.completeUpload(userId, video.id, {
          parts: [{ part_number: 1, etag: '"wrong-etag"' }],
        }),
      ).rejects.toBeInstanceOf(UploadCompletionFailedException);
    });

    it('reverts to draft when the queue is unreachable', async () => {
      const video = await service.initiateUpload(userId, dto());
      const { urls } = await service.presignUploadParts(userId, video.id, {
        part_numbers: [1],
      });
      const part = makeBuffer(FIVE_MB + 512, 11);
      const response = await fetch(urls[0].url, {
        method: 'PUT',
        body: new Uint8Array(part),
      });
      const etag = response.headers.get('etag') as string;

      queueAdd.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        service.completeUpload(userId, video.id, {
          parts: [{ part_number: 1, etag }],
        }),
      ).rejects.toThrow();

      const reloaded = await videoRepository.findOneBy({ id: video.id });
      expect(reloaded.status).toBe(VideoStatus.DRAFT);
      expect(reloaded.upload_id).toBe(video.upload_id);
    });
  });

  describe('ownership', () => {
    it('hides other users videos from getOwnedVideo', async () => {
      const video = await service.initiateUpload(userId, dto());

      const other = await userRepository.save(
        userRepository.create({
          email: `other-${counter}@example.com`,
          password: 'hashed-password',
        }),
      );

      await expect(service.getOwnedVideo(other.id, video.id)).rejects.toThrow(
        'Video not found',
      );
    });
  });
});
