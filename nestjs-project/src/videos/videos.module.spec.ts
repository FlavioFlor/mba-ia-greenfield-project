import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { createTestDataSource } from '../test/create-test-data-source';
import { StorageModule } from '../storage/storage.module';
import { S3_CLIENT, S3_PUBLIC_CLIENT } from '../storage/storage.tokens';
import { Video } from './entities/video.entity';
import { VideosModule } from './videos.module';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosModule', () => {
  it('should compile with TypeOrm, Channels, Storage, and queue wiring', async () => {
    const stubClient = { send: jest.fn() };

    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        BullModule.forRoot({
          connection: { host: 'redis', port: 6379 },
        }),
        StorageModule,
        VideosModule,
      ],
    })
      .overrideProvider(S3_CLIENT)
      .useValue(stubClient)
      .overrideProvider(S3_PUBLIC_CLIENT)
      .useValue(stubClient)
      .compile();

    expect(module).toBeDefined();
    await module.close();
  }, 30000);
});
