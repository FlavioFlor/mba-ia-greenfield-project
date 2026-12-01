import { Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { VideoProcessingModule } from '../video-processing/video-processing.module';
import { StorageModule } from '../storage/storage.module';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { envValidationSchema } from '../config/env.validation';

/**
 * Root module of the video worker application.
 *
 * The worker is a dedicated process (see compose service `video-worker`)
 * that consumes jobs from the video-processing queue. It boots a Nest
 * application context (no HTTP server) and shares the same
 * configuration/persistence conventions as the API: Joi-validated env,
 * namespaced configs and TypeORM with auto-loaded entities.
 *
 * `VideoProcessingModule` registers the BullMQ processor — it is imported
 * here (and only here), never by `AppModule`: the API only produces jobs.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [databaseConfig, storageConfig, queueConfig],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [databaseConfig.KEY],
      useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
        type: 'postgres' as const,
        host: dbConfig.host,
        port: dbConfig.port,
        username: dbConfig.username,
        password: dbConfig.password,
        database: dbConfig.name,
        autoLoadEntities: true,
        synchronize: false,
      }),
    }),
    BullModule.forRootAsync({
      inject: [queueConfig.KEY],
      useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
        connection: { host: cfg.redisHost, port: cfg.redisPort },
      }),
    }),
    StorageModule,
    VideoProcessingModule,
  ],
})
export class WorkerAppModule {}
