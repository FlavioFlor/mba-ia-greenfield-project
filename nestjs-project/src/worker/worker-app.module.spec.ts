import { Test } from '@nestjs/testing';
import { WorkerAppModule } from './worker-app.module';
import { VideoProcessingService } from '../video-processing/video-processing.service';
import { VideoProcessor } from '../video-processing/video-processor';

/**
 * Compiles the worker application module graph — the same module the
 * `video-worker` Compose service boots. The heavy collaborators (DB,
 * Redis, MinIO) are provided by the Compose stack the suite runs against.
 */
describe('WorkerAppModule', () => {
  it('should compile and resolve the processor and processing service', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerAppModule],
    }).compile();

    expect(
      moduleRef.get(VideoProcessingService, { strict: false }),
    ).toBeDefined();
    expect(moduleRef.get(VideoProcessor, { strict: false })).toBeDefined();

    await moduleRef.close();
  }, 30000);
});
