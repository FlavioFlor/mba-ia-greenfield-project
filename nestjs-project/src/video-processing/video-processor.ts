import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { VideoProcessingService } from './video-processing.service';
import { VIDEO_PROCESSING_QUEUE } from '../videos/videos.constants';

/**
 * Consumes jobs from the `video-processing` queue. Concurrency is 1 —
 * ffprobe/ffmpeg are CPU-bound and one video at a time per worker keeps
 * request handling (in other containers) unaffected.
 *
 * This class is registered ONLY in the worker application module graph
 * (`VideoProcessingModule` → `WorkerAppModule`) — never in `AppModule`.
 * A guard test asserts the API does not resolve this processor.
 */
@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 1 })
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(private readonly videoProcessingService: VideoProcessingService) {
    super();
  }

  override async process(job: Job<{ videoId: string }>): Promise<void> {
    this.logger.log(
      `Job ${job.id} (name=${job.name}) started for video ${job.data.videoId}`,
    );
    await this.videoProcessingService.process(job.data.videoId);
  }

  /**
   * Failure policy (phase-03-videos/TD-10): while attempts remain the row
   * stays `processing` (BullMQ schedules the retry); once the attempts are
   * exhausted the video is marked `error` with the failure message.
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<{ videoId: string }>, error: Error): Promise<void> {
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade >= attempts) {
      await this.videoProcessingService.markAsError(
        job.data.videoId,
        error.message,
      );
    }
  }
}
