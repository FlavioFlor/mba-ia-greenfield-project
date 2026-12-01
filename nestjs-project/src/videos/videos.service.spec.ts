import { QueryFailedError } from 'typeorm';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { Channel } from '../channels/entities/channel.entity';
import {
  FileTooLargeException,
  InvalidRangeException,
  InvalidVideoStateException,
  QueueUnavailableException,
  UnsupportedVideoTypeException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { VideosService } from './videos.service';
import {
  VIDEO_PART_SIZE,
  VIDEO_PROCESSING_JOB_NAME,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';

const CHANNEL_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '22222222-2222-2222-2222-222222222222';

function uniqueViolationOn(column: string): QueryFailedError {
  const error = new QueryFailedError('INSERT ...', [], new Error('dup'));
  return Object.assign(error, {
    code: '23505',
    detail: `Key (${column})=(x) already exists.`,
  });
}

describe('VideosService', () => {
  let service: VideosService;
  let videoRepository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
    update: jest.Mock;
  };
  let channelRepository: { findOne: jest.Mock };
  let storage: {
    createMultipartUpload: jest.Mock;
    presignUploadPart: jest.Mock;
    completeMultipartUpload: jest.Mock;
    headObject: jest.Mock;
    getObject: jest.Mock;
    putObject: jest.Mock;
    presignGetObject: jest.Mock;
    presignInternalGetObject: jest.Mock;
  };
  let videoQueue: { add: jest.Mock };

  function baseVideo(overrides: Record<string, unknown> = {}): Video {
    return {
      id: '33333333-3333-3333-3333-333333333333',
      url_id: 'abc123xyz01',
      channel_id: CHANNEL_ID,
      title: 'My video',
      status: VideoStatus.DRAFT,
      file_name: 'video.mp4',
      file_size: 80 * 1024 * 1024,
      content_type: 'video/mp4',
      storage_key: 'videos/33333333-3333-3333-3333-333333333333/original.mp4',
      thumbnail_key: null,
      upload_id: 'upload-session-1',
      duration_seconds: null,
      metadata: null,
      error_message: null,
      created_at: new Date('2026-12-01T00:00:00Z'),
      updated_at: new Date('2026-12-01T00:00:00Z'),
      channel: { id: CHANNEL_ID, user_id: USER_ID },
      ...overrides,
    } as Video;
  }

  beforeEach(async () => {
    videoRepository = {
      create: jest.fn((values) => values),
      save: jest.fn(async (video) => video),
      findOne: jest.fn(),
      delete: jest.fn(async () => undefined),
      update: jest.fn(async () => undefined),
    };
    channelRepository = { findOne: jest.fn() };
    storage = {
      createMultipartUpload: jest.fn(async () => 'upload-session-1'),
      presignUploadPart: jest.fn(
        async (_key, _uploadId, partNumber) =>
          `http://storage.example/signed-part-${partNumber}`,
      ),
      completeMultipartUpload: jest.fn(async () => undefined),
      headObject: jest.fn(async () => ({
        contentLength: 1000,
        contentType: 'video/mp4',
      })),
      getObject: jest.fn(async () => ({
        stream: {} as never,
        contentLength: 100,
        contentType: 'video/mp4',
      })),
      putObject: jest.fn(async () => undefined),
      presignGetObject: jest.fn(async () => 'http://storage.example/dl'),
      presignInternalGetObject: jest.fn(
        async () => 'http://storage.example/internal',
      ),
    };
    videoQueue = { add: jest.fn(async () => ({ id: 'job-1' })) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: getRepositoryToken(Channel), useValue: channelRepository },
        { provide: StorageService, useValue: storage },
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: videoQueue,
        },
      ],
    }).compile();

    service = moduleRef.get(VideosService);
  });

  describe('initiateUpload', () => {
    const dto: InitiateUploadDto = {
      title: 'My video',
      file_name: 'movie.mp4',
      file_size: 32 * 1024 * 1024,
      content_type: 'video/mp4',
    };

    it('rejects files above the 10GB limit before touching storage', async () => {
      await expect(
        service.initiateUpload(USER_ID, {
          ...dto,
          file_size: 10 * 1024 * 1024 * 1024 + 1,
        }),
      ).rejects.toBeInstanceOf(FileTooLargeException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
      expect(videoRepository.save).not.toHaveBeenCalled();
    });

    it('rejects content types outside the whitelist', async () => {
      await expect(
        service.initiateUpload(USER_ID, {
          ...dto,
          content_type: 'application/zip' as never,
        }),
      ).rejects.toBeInstanceOf(UnsupportedVideoTypeException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('answers 404 when the user has no channel', async () => {
      channelRepository.findOne.mockResolvedValue(null);

      await expect(service.initiateUpload(USER_ID, dto)).rejects.toBeInstanceOf(
        VideoNotFoundException,
      );
    });

    it('persists a draft with the storage key derived from the whitelist extension', async () => {
      channelRepository.findOne.mockResolvedValue({
        id: CHANNEL_ID,
        user_id: USER_ID,
      });

      const video = await service.initiateUpload(USER_ID, {
        ...dto,
        file_name: '../../evil.txt',
        content_type: 'video/webm',
      });

      expect(video.status).toBe(VideoStatus.DRAFT);
      expect(video.upload_id).toBe('upload-session-1');
      expect(video.storage_key).toMatch(
        /^videos\/[0-9a-f-]{36}\/original\.webm$/,
      );
      expect(video.url_id).toHaveLength(11);
      expect(storage.createMultipartUpload).toHaveBeenCalledWith(
        video.storage_key,
        'video/webm',
      );
    });

    it('compensates by deleting the row when the multipart session cannot be opened', async () => {
      channelRepository.findOne.mockResolvedValue({
        id: CHANNEL_ID,
        user_id: USER_ID,
      });
      storage.createMultipartUpload.mockRejectedValue(
        new Error('storage down'),
      );

      await expect(service.initiateUpload(USER_ID, dto)).rejects.toThrow(
        'storage down',
      );
      expect(videoRepository.delete).toHaveBeenCalledWith(expect.any(String));
    });

    it('regenerates the url_id on a unique collision', async () => {
      channelRepository.findOne.mockResolvedValue({
        id: CHANNEL_ID,
        user_id: USER_ID,
      });
      videoRepository.save
        .mockRejectedValueOnce(uniqueViolationOn('url_id'))
        .mockResolvedValue(baseVideo());

      const video = await service.initiateUpload(USER_ID, dto);

      expect(video).toBeDefined();
      expect(videoRepository.save).toHaveBeenCalledTimes(3); // failed draft, retried draft, upload_id update
    });
  });

  describe('getOwnedVideo', () => {
    it('returns the video for the owner', async () => {
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);

      await expect(service.getOwnedVideo(USER_ID, video.id)).resolves.toBe(
        video,
      );
    });

    it('throws 404 when the video does not exist or is not owned', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.getOwnedVideo(USER_ID, 'missing-id'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('presignUploadParts', () => {
    it('signs exactly the requested part numbers with the session id', async () => {
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);

      const result = await service.presignUploadParts(USER_ID, video.id, {
        part_numbers: [1, 3, 5],
      });

      expect(result.upload_id).toBe('upload-session-1');
      expect(result.part_size).toBe(VIDEO_PART_SIZE);
      expect(result.urls).toEqual([
        { part_number: 1, url: 'http://storage.example/signed-part-1' },
        { part_number: 3, url: 'http://storage.example/signed-part-3' },
        { part_number: 5, url: 'http://storage.example/signed-part-5' },
      ]);
    });

    it('throws 409 when the video is not a draft', async () => {
      const video = baseVideo({ status: VideoStatus.PROCESSING });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.presignUploadParts(USER_ID, video.id, { part_numbers: [1] }),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
    });

    it('throws 409 when the multipart session is gone', async () => {
      const video = baseVideo({ upload_id: null });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.presignUploadParts(USER_ID, video.id, { part_numbers: [1] }),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
    });

    it('rejects part numbers beyond the video parts count', async () => {
      // 80MB / 16MiB part size => 5 parts
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.presignUploadParts(USER_ID, video.id, { part_numbers: [6] }),
      ).rejects.toThrow('part_number 6 exceeds');
      expect(storage.presignUploadPart).not.toHaveBeenCalled();
    });
  });

  describe('completeUpload', () => {
    it('finalizes storage with parts sorted by part number, moves to processing, and enqueues the job', async () => {
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);

      const result = await service.completeUpload(USER_ID, video.id, {
        parts: [
          { part_number: 2, etag: '"etag-2"' },
          { part_number: 1, etag: '"etag-1"' },
        ],
      });

      expect(storage.completeMultipartUpload).toHaveBeenCalledWith(
        video.storage_key,
        'upload-session-1',
        [
          { PartNumber: 1, ETag: '"etag-1"' },
          { PartNumber: 2, ETag: '"etag-2"' },
        ],
      );
      expect(result).toEqual({
        id: video.id,
        url_id: video.url_id,
        status: VideoStatus.PROCESSING,
      });
      expect(video.status).toBe(VideoStatus.PROCESSING);
      expect(video.upload_id).toBeNull();
      expect(videoQueue.add).toHaveBeenCalledWith(
        VIDEO_PROCESSING_JOB_NAME,
        { videoId: video.id },
        expect.objectContaining({ attempts: 3 }),
      );
    });

    it('throws 409 when the video is not a draft', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.completeUpload(USER_ID, video.id, {
          parts: [{ part_number: 1, etag: '"etag-1"' }],
        }),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('reverts to draft and throws 503 when the queue is unreachable', async () => {
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);
      videoQueue.add.mockRejectedValue(new Error('redis down'));

      await expect(
        service.completeUpload(USER_ID, video.id, {
          parts: [{ part_number: 1, etag: '"etag-1"' }],
        }),
      ).rejects.toBeInstanceOf(QueueUnavailableException);

      // first save: processing; second save: compensation back to draft
      expect(videoRepository.save).toHaveBeenCalledTimes(2);
      expect(video.status).toBe(VideoStatus.DRAFT);
      expect(video.upload_id).toBe('upload-session-1');
    });
  });

  describe('getReadyVideoByUrlId', () => {
    it('returns a ready video', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(service.getReadyVideoByUrlId(video.url_id)).resolves.toBe(
        video,
      );
      expect(videoRepository.findOne).toHaveBeenCalledWith({
        where: { url_id: video.url_id, status: VideoStatus.READY },
      });
    });

    it('throws 404 for draft/processing/error videos', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.getReadyVideoByUrlId('notready001'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('getVideoStream', () => {
    it('returns the full object (200) when no range header is present', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      const info = await service.getVideoStream(video.url_id);

      expect(info.statusCode).toBe(200);
      expect(info.contentRange).toBeNull();
      expect(info.videoSize).toBe(1000);
      expect(info.contentLength).toBe(100);
      expect(storage.getObject).toHaveBeenCalledWith(video.storage_key);
    });

    it('returns the exact requested slice (206) with a content range', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      const info = await service.getVideoStream(video.url_id, 'bytes=100-199');

      expect(info.statusCode).toBe(206);
      expect(info.contentRange).toBe('bytes 100-199/1000');
      expect(storage.getObject).toHaveBeenCalledWith(
        video.storage_key,
        'bytes=100-199',
      );
    });

    it('throws 416 for unsatisfiable ranges', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.getVideoStream(video.url_id, 'bytes=999999-'),
      ).rejects.toBeInstanceOf(InvalidRangeException);
      expect(storage.getObject).not.toHaveBeenCalled();
    });

    it('throws 404 when the video is not ready', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.getVideoStream('notready001'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('getDownloadUrl', () => {
    it('presigns an attachment URL with the sanitized original file name', async () => {
      const video = baseVideo({ status: VideoStatus.READY });
      videoRepository.findOne.mockResolvedValue(video);

      await service.getDownloadUrl(video.url_id);

      expect(storage.presignGetObject).toHaveBeenCalledWith(
        video.storage_key,
        expect.objectContaining({
          responseContentDisposition: 'attachment; filename="video.mp4"',
        }),
      );
    });

    it('sanitizes dangerous characters in the file name', async () => {
      const video = baseVideo({
        status: VideoStatus.READY,
        file_name: '../ev"il\r\nname.mp4',
      });
      videoRepository.findOne.mockResolvedValue(video);

      await service.getDownloadUrl(video.url_id);

      const { responseContentDisposition } = storage.presignGetObject.mock
        .calls[0][1] as { responseContentDisposition: string };
      // the filename is quoted by the disposition syntax; the quoted value
      // itself must be free of quotes, control chars, and path separators
      expect(responseContentDisposition).toMatch(
        /^attachment; filename="[^"\r\n/]*"$/,
      );
    });
  });

  describe('getThumbnailStream', () => {
    it('streams the thumbnail object', async () => {
      const video = baseVideo({
        status: VideoStatus.READY,
        thumbnail_key: 'videos/x/thumbnail.jpg',
      });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(service.getThumbnailStream(video.url_id)).resolves.toEqual({
        stream: expect.anything(),
        contentLength: 100,
        contentType: 'video/mp4',
      });
      expect(storage.getObject).toHaveBeenCalledWith(video.thumbnail_key);
    });

    it('throws 404 when the thumbnail has not been generated', async () => {
      const video = baseVideo({
        status: VideoStatus.READY,
        thumbnail_key: null,
      });
      videoRepository.findOne.mockResolvedValue(video);

      await expect(
        service.getThumbnailStream(video.url_id),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });
});
