import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import type { Readable } from 'node:stream';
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
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignUploadPartsDto } from './dto/presign-upload-parts.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { parseRangeHeader, UNSATISFIABLE } from './range.util';
import { generateVideoUrlId } from './url-id.util';
import {
  ALLOWED_VIDEO_CONTENT_TYPES,
  VIDEO_MAX_FILE_SIZE,
  VIDEO_PART_SIZE,
  VIDEO_PROCESSING_JOB_NAME,
  VIDEO_PROCESSING_JOB_OPTIONS,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const URL_ID_COLUMN = 'url_id';
const URL_ID_GENERATION_ATTEMPTS = 5;

function isPgUniqueViolationOnColumn(err: unknown, column: string): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as QueryFailedError & { code?: string; detail?: unknown };
  return (
    e.code === PG_UNIQUE_VIOLATION &&
    typeof e.detail === 'string' &&
    e.detail.includes(column)
  );
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(Channel)
    private readonly channelRepository: Repository<Channel>,
    private readonly storage: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue,
  ) {}

  /**
   * Starts an upload: pre-registers the video as a `draft` owned by the
   * user's channel, derives the storage key from the generated video id
   * (never from the client's file name), and opens the S3 multipart
   * session. The API never receives file bytes — parts are uploaded by
   * the client directly to storage via presigned URLs.
   */
  async initiateUpload(userId: string, dto: InitiateUploadDto): Promise<Video> {
    if (dto.file_size > VIDEO_MAX_FILE_SIZE) {
      throw new FileTooLargeException();
    }

    const extension = ALLOWED_VIDEO_CONTENT_TYPES[dto.content_type];
    if (!extension) {
      throw new UnsupportedVideoTypeException();
    }

    const channel = await this.channelRepository.findOne({
      where: { user_id: userId },
    });
    if (!channel) {
      throw new VideoNotFoundException();
    }

    const videoId = randomUUID();
    const storageKey = `videos/${videoId}/original.${extension}`;

    for (let attempt = 0; attempt < URL_ID_GENERATION_ATTEMPTS; attempt++) {
      let video: Video;
      try {
        video = await this.videoRepository.save(
          this.videoRepository.create({
            id: videoId,
            url_id: generateVideoUrlId(),
            channel_id: channel.id,
            title: dto.title,
            status: VideoStatus.DRAFT,
            file_name: dto.file_name,
            file_size: dto.file_size,
            content_type: dto.content_type,
            storage_key: storageKey,
          }),
        );
      } catch (error) {
        if (isPgUniqueViolationOnColumn(error, URL_ID_COLUMN)) {
          // url_id collision — regenerate and retry
          continue;
        }
        throw error;
      }

      try {
        const uploadId = await this.storage.createMultipartUpload(
          storageKey,
          dto.content_type,
        );
        video.upload_id = uploadId;
        return await this.videoRepository.save(video);
      } catch (error) {
        // Compensate: no draft rows without a live multipart session.
        await this.videoRepository.delete(video.id);
        throw error;
      }
    }

    throw new Error(
      'Could not generate a unique url_id — please retry the request',
    );
  }

  /**
   * Loads a video owned by the given user. A missing row and a row owned
   * by someone else are indistinguishable (404) — ownership is not revealed.
   */
  async getOwnedVideo(userId: string, videoId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId, channel: { user_id: userId } },
      relations: { channel: true },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  /** Number of parts the client must upload for the given file size. */
  getPartsCount(fileSize: number): number {
    return Math.ceil(fileSize / VIDEO_PART_SIZE);
  }

  /**
   * Presigns a batch of part-upload URLs so the client can PUT parts
   * directly to storage. Only valid while the video is a `draft` with an
   * open multipart session.
   */
  async presignUploadParts(
    userId: string,
    videoId: string,
    dto: PresignUploadPartsDto,
  ): Promise<PresignedUploadPartsResult> {
    const video = await this.getOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new InvalidVideoStateException();
    }

    const partsCount = this.getPartsCount(video.file_size);
    const outOfRange = dto.part_numbers.find((n) => n > partsCount);
    if (outOfRange !== undefined) {
      throw new BadRequestException(
        `part_number ${outOfRange} exceeds the video parts count (${partsCount})`,
      );
    }

    const urls = await Promise.all(
      dto.part_numbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          video.upload_id as string,
          partNumber,
        ),
      })),
    );

    return {
      upload_id: video.upload_id,
      part_size: VIDEO_PART_SIZE,
      urls,
    };
  }

  /**
   * Finalizes the multipart upload in storage, flips the video to
   * `processing`, and enqueues the processing job. If the queue is
   * unreachable, the row is reverted to `draft` (compensation — no
   * `processing` rows without a job) and a 503 is raised so the client
   * can retry.
   */
  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<CompleteUploadResult> {
    const video = await this.getOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new InvalidVideoStateException();
    }

    const uploadId = video.upload_id;
    const parts = [...dto.parts]
      .sort((a, b) => a.part_number - b.part_number)
      .map((part) => ({ PartNumber: part.part_number, ETag: part.etag }));

    await this.storage.completeMultipartUpload(
      video.storage_key,
      uploadId,
      parts,
    );

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    await this.videoRepository.save(video);

    try {
      await this.videoQueue.add(
        VIDEO_PROCESSING_JOB_NAME,
        { videoId: video.id },
        VIDEO_PROCESSING_JOB_OPTIONS,
      );
    } catch (error) {
      // Compensate: revert to draft so the row never sits in `processing`
      // without a queued job.
      video.status = VideoStatus.DRAFT;
      video.upload_id = uploadId;
      await this.videoRepository.save(video);
      this.logger.error(
        `Failed to enqueue processing job for video ${video.id}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new QueueUnavailableException();
    }

    return { id: video.id, url_id: video.url_id, status: video.status };
  }

  // ---- Public delivery (SI-03.7) ----

  /**
   * Loads a video by its public `url_id`, requiring `ready` status.
   * Draft/processing/error videos are not publicly observable (404 — same
   * code as a nonexistent id).
   */
  async getReadyVideoByUrlId(urlId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { url_id: urlId, status: VideoStatus.READY },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  /**
   * Streams a ready video with HTTP range semantics: 200 with the full
   * object when no Range header is present, 206 with the exact requested
   * slice otherwise, and 416 (InvalidRangeException) for malformed or
   * unsatisfiable ranges.
   */
  async getVideoStream(
    urlId: string,
    rangeHeader?: string,
  ): Promise<VideoStreamInfo> {
    const video = await this.getReadyVideoByUrlId(urlId);
    const head = await this.storage.headObject(video.storage_key);

    if (rangeHeader === undefined) {
      const object = await this.storage.getObject(video.storage_key);
      return {
        statusCode: 200,
        stream: object.stream,
        contentLength: object.contentLength,
        contentType: object.contentType,
        contentRange: null,
        videoSize: head.contentLength,
      };
    }

    const range = parseRangeHeader(rangeHeader, head.contentLength);
    if (range === UNSATISFIABLE) {
      throw new InvalidRangeException();
    }

    const object = await this.storage.getObject(
      video.storage_key,
      `bytes=${range.start}-${range.end}`,
    );
    return {
      statusCode: 206,
      stream: object.stream,
      contentLength: object.contentLength,
      contentType: object.contentType,
      contentRange: `bytes ${range.start}-${range.end}/${head.contentLength}`,
      videoSize: head.contentLength,
    };
  }

  /**
   * Presigns a download URL (public storage endpoint) with an attachment
   * disposition, forcing a "save as" download of the original file name.
   */
  async getDownloadUrl(urlId: string): Promise<string> {
    const video = await this.getReadyVideoByUrlId(urlId);
    return this.storage.presignGetObject(video.storage_key, {
      responseContentDisposition: `attachment; filename="${sanitizeFileName(
        video.file_name,
      )}"`,
      expiresIn: DOWNLOAD_URL_EXPIRY_SECONDS,
    });
  }

  /**
   * Streams the generated thumbnail JPEG of a ready video.
   */
  async getThumbnailStream(
    urlId: string,
  ): Promise<{ stream: Readable; contentLength: number; contentType: string }> {
    const video = await this.getReadyVideoByUrlId(urlId);
    if (!video.thumbnail_key) {
      throw new VideoNotFoundException();
    }
    const object = await this.storage.getObject(video.thumbnail_key);
    return object;
  }
}

const DOWNLOAD_URL_EXPIRY_SECONDS = 3600;

/**
 * Neutralizes characters that are invalid in a Content-Disposition
 * filename (quotes, backslashes, control chars, path separators) and caps
 * the length.
 */
function sanitizeFileName(name: string): string {
  const sanitized = name
    .replace(/["\\\r\n/]/g, '_')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
  return sanitized.slice(0, 128) || 'video';
}

export interface VideoStreamInfo {
  statusCode: number;
  stream: Readable;
  contentLength: number;
  contentType: string;
  contentRange: string | null;
  videoSize: number;
}

export interface PresignedUploadPartsResult {
  upload_id: string | null;
  part_size: number;
  urls: Array<{ part_number: number; url: string }>;
}

export interface CompleteUploadResult {
  id: string;
  url_id: string;
  status: string;
}
