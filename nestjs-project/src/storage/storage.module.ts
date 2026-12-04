import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { S3Client } from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { S3_CLIENT, S3_PUBLIC_CLIENT } from './storage.tokens';
import { StorageService } from './storage.service';

/**
 * Owns all S3 communication for the application (API and worker alike).
 *
 * Two clients are provisioned from the same storage config:
 * - `S3_CLIENT` — bound to the internal (Docker) endpoint; used for object
 *   operations and for presigning URLs consumed inside the Compose network
 *   (worker ffmpeg/ffprobe inputs).
 * - `S3_PUBLIC_CLIENT` — bound to the public endpoint; used only to presign
 *   URLs handed to clients outside Docker (download redirects). SigV4 signs
 *   the Host header, so each URL must be signed with the endpoint its
 *   consumer will actually use.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: S3_CLIENT,
      inject: [storageConfig.KEY],
      useFactory: (cfg: ConfigType<typeof storageConfig>) =>
        new S3Client({
          region: cfg.region,
          endpoint: cfg.endpoint,
          credentials: {
            accessKeyId: cfg.accessKey,
            secretAccessKey: cfg.secretKey,
          },
          forcePathStyle: true,
        }),
    },
    {
      provide: S3_PUBLIC_CLIENT,
      inject: [storageConfig.KEY],
      useFactory: (cfg: ConfigType<typeof storageConfig>) =>
        new S3Client({
          region: cfg.region,
          endpoint: cfg.publicEndpoint,
          credentials: {
            accessKeyId: cfg.accessKey,
            secretAccessKey: cfg.secretKey,
          },
          forcePathStyle: true,
        }),
    },
    StorageService,
  ],
  exports: [StorageService],
})
export class StorageModule {}
