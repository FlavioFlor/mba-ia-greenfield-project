import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { StorageService } from '../storage/storage.service';
import { VideoProcessingService } from './video-processing.service';

jest.mock('./media-process.util', () => ({
  probeVideo: jest.fn(),
  extractThumbnail: jest.fn(),
}));

const { probeVideo, extractThumbnail } = jest.requireMock(
  './media-process.util',
);

const VIDEO_ID = '33333333-3333-3333-3333-333333333333';

function baseVideo(overrides: Record<string, unknown> = {}): Video {
  return {
    id: VIDEO_ID,
    url_id: 'abc123xyz01',
    channel_id: '11111111-1111-1111-1111-111111111111',
    title: 'My video',
    status: VideoStatus.PROCESSING,
    file_name: 'video.mp4',
    file_size: 1024,
    content_type: 'video/mp4',
    storage_key: `videos/${VIDEO_ID}/original.mp4`,
    thumbnail_key: null,
    upload_id: null,
    duration_seconds: null,
    metadata: null,
    error_message: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as Video;
}

describe('VideoProcessingService', () => {
  let service: VideoProcessingService;
  let videoRepository: {
    findOne: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let storage: {
    presignInternalGetObject: jest.Mock;
    putObject: jest.Mock;
  };

  beforeEach(async () => {
    videoRepository = {
      findOne: jest.fn(),
      save: jest.fn(async (video) => video),
      update: jest.fn(async () => undefined),
    };
    storage = {
      presignInternalGetObject: jest.fn(
        async () => 'http://storage:9000/signed-input',
      ),
      putObject: jest.fn(async () => undefined),
    };
    probeVideo.mockReset();
    extractThumbnail.mockReset();

    const moduleRef = await Test.createTestingModule({
      providers: [
        VideoProcessingService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();

    service = moduleRef.get(VideoProcessingService);
  });

  describe('process', () => {
    it('probes, extracts the thumbnail, uploads it, and marks the video ready', async () => {
      const video = baseVideo();
      videoRepository.findOne.mockResolvedValue(video);
      probeVideo.mockResolvedValue({
        durationSeconds: 12.5,
        metadata: {
          format_name: 'mov,mp4',
          video: { codec_name: 'h264', width: 320, height: 240 },
        },
      });
      const thumbnailBuffer = Buffer.from('fake-jpeg');
      extractThumbnail.mockResolvedValue(thumbnailBuffer);

      await service.process(VIDEO_ID);

      expect(storage.presignInternalGetObject).toHaveBeenCalledWith(
        video.storage_key,
      );
      expect(probeVideo).toHaveBeenCalledWith(
        'http://storage:9000/signed-input',
      );
      expect(extractThumbnail).toHaveBeenCalledWith(
        'http://storage:9000/signed-input',
      );
      expect(storage.putObject).toHaveBeenCalledWith(
        `videos/${VIDEO_ID}/thumbnail.jpg`,
        thumbnailBuffer,
        'image/jpeg',
      );
      expect(video.status).toBe(VideoStatus.READY);
      expect(video.duration_seconds).toBe(12.5);
      expect(video.metadata).toEqual({
        format_name: 'mov,mp4',
        video: { codec_name: 'h264', width: 320, height: 240 },
      });
      expect(video.thumbnail_key).toBe(`videos/${VIDEO_ID}/thumbnail.jpg`);
      expect(video.error_message).toBeNull();
      expect(videoRepository.save).toHaveBeenCalledWith(video);
    });

    it('discards the job silently when the video no longer exists', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(service.process('missing-id')).resolves.toBeUndefined();
      expect(probeVideo).not.toHaveBeenCalled();
      expect(videoRepository.save).not.toHaveBeenCalled();
    });

    it('propagates probe failures for the queue to retry', async () => {
      videoRepository.findOne.mockResolvedValue(baseVideo());
      probeVideo.mockRejectedValue(new Error('corrupt input'));

      await expect(service.process(VIDEO_ID)).rejects.toThrow('corrupt input');
      expect(videoRepository.save).not.toHaveBeenCalled();
    });

    it('reprocesses a ready video idempotently', async () => {
      const video = baseVideo({
        status: VideoStatus.READY,
        duration_seconds: 5,
        metadata: { format_name: 'old' },
        thumbnail_key: 'videos/old/thumbnail.jpg',
      });
      videoRepository.findOne.mockResolvedValue(video);
      probeVideo.mockResolvedValue({
        durationSeconds: 5,
        metadata: { format_name: 'mov,mp4' },
      });
      extractThumbnail.mockResolvedValue(Buffer.from('jpeg'));

      await service.process(VIDEO_ID);

      expect(video.status).toBe(VideoStatus.READY);
      expect(video.metadata).toEqual({ format_name: 'mov,mp4' });
      expect(videoRepository.save).toHaveBeenCalled();
    });
  });

  describe('markAsError', () => {
    it('sets the error status with a truncated message', async () => {
      await service.markAsError(VIDEO_ID, 'x'.repeat(600));

      expect(videoRepository.update).toHaveBeenCalledWith(VIDEO_ID, {
        status: VideoStatus.ERROR,
        error_message: 'x'.repeat(500),
      });
    });
  });
});
