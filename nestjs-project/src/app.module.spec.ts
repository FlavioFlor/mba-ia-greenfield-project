import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';
import { VideoProcessor } from './video-processing/video-processor';

/**
 * TD-05 guard: the API application must never register the queue
 * processor — only the dedicated worker does. An accidental import of
 * `VideoProcessingModule` into `AppModule` (directly or transitively)
 * would make API containers consume processing jobs.
 */
describe('AppModule (processor isolation guard)', () => {
  it('should not resolve the video processor', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    expect(() => moduleRef.get(VideoProcessor, { strict: false })).toThrow();

    await moduleRef.close();
  }, 30000);
});
