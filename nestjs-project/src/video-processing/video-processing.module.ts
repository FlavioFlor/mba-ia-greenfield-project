import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../videos/videos.constants';
import { VideoProcessor } from './video-processor';
import { VideoProcessingService } from './video-processing.service';

/**
 * Worker-side module: registers the BullMQ processor that consumes the
 * video-processing queue. Imported ONLY by `WorkerAppModule` (the worker
 * container's root module) — never by `AppModule`, so the API never
 * consumes jobs.
 */
@Module({
  imports: [
    // Channel and User are registered because the Video relation chain
    // (Video → Channel → User) must be resolvable in the worker's data
    // source; only the Video repository is consumed.
    TypeOrmModule.forFeature([Video, Channel, User]),
    BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
  ],
  providers: [VideoProcessingService, VideoProcessor],
  exports: [VideoProcessingService],
})
export class VideoProcessingModule {}
