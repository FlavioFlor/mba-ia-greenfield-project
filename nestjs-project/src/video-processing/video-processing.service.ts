import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { extractThumbnail, probeVideo } from './media-process.util';

const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';

/**
 * Processes a video: extracts duration/metadata via ffprobe, generates the
 * automatic thumbnail via ffmpeg, uploads the thumbnail to storage, and
 * flips the video status to `ready`. Both ffprobe and ffmpeg read the
 * video over a short-lived internal presigned URL — no full download, no
 * temp video file.
 *
 * The processing is idempotent: reprocessing a `ready` video regenerates
 * its metadata and thumbnail and returns to `ready` (required by the
 * at-least-once delivery semantics of the queue).
 */
@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
  ) {}

  async process(videoId: string): Promise<void> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      this.logger.warn(`Video ${videoId} not found — job discarded`);
      return;
    }

    const inputUrl = await this.storage.presignInternalGetObject(
      video.storage_key,
    );

    const { durationSeconds, metadata } = await probeVideo(inputUrl);
    const thumbnailBuffer = await extractThumbnail(inputUrl);

    const thumbnailKey = `videos/${video.id}/thumbnail.jpg`;
    await this.storage.putObject(
      thumbnailKey,
      thumbnailBuffer,
      THUMBNAIL_CONTENT_TYPE,
    );

    video.status = VideoStatus.READY;
    video.duration_seconds = durationSeconds;
    video.metadata = metadata;
    video.thumbnail_key = thumbnailKey;
    video.error_message = null;
    await this.videoRepository.save(video);

    this.logger.log(
      `Video ${video.id} processed — duration ${durationSeconds.toFixed(2)}s, ` +
        `thumbnail ${thumbnailBuffer.length} bytes`,
    );
  }

  /**
   * Marks the video as permanently failed (attempts exhausted). Truncates
   * the message to the column limit.
   */
  async markAsError(videoId: string, message: string): Promise<void> {
    await this.videoRepository.update(videoId, {
      status: VideoStatus.ERROR,
      error_message: message.slice(0, 500),
    });
    this.logger.error(
      `Video ${videoId} processing failed permanently: ${message}`,
    );
  }
}
