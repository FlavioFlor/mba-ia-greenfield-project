import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'node:stream';
import {
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import storageConfig from '../config/storage.config';
import { UploadCompletionFailedException } from '../common/exceptions/domain.exception';
import { S3_CLIENT, S3_PUBLIC_CLIENT } from './storage.tokens';

const DEFAULT_PRESIGN_EXPIRY_SECONDS = 3600;

export type MultipartCompletedPart = {
  PartNumber: number;
  ETag: string;
};

export type StorageObjectInfo = {
  contentLength: number;
  contentType: string;
};

export type StorageObjectStream = StorageObjectInfo & {
  stream: Readable;
};

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);

  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client,
    @Inject(S3_PUBLIC_CLIENT) private readonly publicClient: S3Client,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  /**
   * Idempotent bucket bootstrap: creates the bucket, ignoring the
   * "already owned by you" signal. Browser-direct part uploads rely on
   * server-level CORS, which MinIO controls via the
   * `MINIO_API_CORS_ALLOW_ORIGIN` environment variable (wildcard by
   * default) — the S3 bucket-CORS API is not implemented by current
   * MinIO releases, so no bucket-level CORS call is made here.
   */
  private async ensureBucket(): Promise<void> {
    try {
      await this.client.send(
        new CreateBucketCommand({ Bucket: this.config.bucket }),
      );
      this.logger.log(`Bucket "${this.config.bucket}" created`);
    } catch (error) {
      if (this.isS3ErrorName(error, 'BucketAlreadyOwnedByYou')) {
        this.logger.log(`Bucket "${this.config.bucket}" already exists`);
      } else {
        throw error;
      }
    }
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const result = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!result.UploadId) {
      throw new Error('Storage did not return a multipart upload id');
    }
    return result.UploadId;
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresIn: number = DEFAULT_PRESIGN_EXPIRY_SECONDS,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new UploadPartCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: MultipartCompletedPart[],
  ): Promise<void> {
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
    } catch (error) {
      if (
        this.isS3ErrorName(error, 'NoSuchUpload') ||
        this.isS3ErrorName(error, 'InvalidPart')
      ) {
        throw new UploadCompletionFailedException();
      }
      throw error;
    }
  }

  async headObject(key: string): Promise<StorageObjectInfo> {
    const result = await this.client.send(
      new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    return {
      contentLength: result.ContentLength ?? 0,
      contentType: result.ContentType ?? 'application/octet-stream',
    };
  }

  async getObject(key: string, range?: string): Promise<StorageObjectStream> {
    const result = await this.client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }),
    );
    if (!result.Body) {
      throw new Error(`Storage object "${key}" has no body`);
    }
    return {
      stream: result.Body as Readable,
      contentLength: result.ContentLength ?? 0,
      contentType: result.ContentType ?? 'application/octet-stream',
    };
  }

  async putObject(
    key: string,
    body: Buffer | Readable,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /**
   * Presigns a GET on the public endpoint — for URLs handed to clients
   * outside the Docker network (download redirects). Optionally bakes a
   * response content disposition into the signature.
   */
  async presignGetObject(
    key: string,
    options: {
      responseContentDisposition?: string;
      expiresIn?: number;
    } = {},
  ): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ...(options.responseContentDisposition
          ? { ResponseContentDisposition: options.responseContentDisposition }
          : {}),
      }),
      { expiresIn: options.expiresIn ?? DEFAULT_PRESIGN_EXPIRY_SECONDS },
    );
  }

  /**
   * Presigns a GET on the internal endpoint — for consumers inside the
   * Compose network (the worker passes this URL to ffprobe/ffmpeg).
   */
  async presignInternalGetObject(
    key: string,
    expiresIn: number = DEFAULT_PRESIGN_EXPIRY_SECONDS,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      { expiresIn },
    );
  }

  private isS3ErrorName(error: unknown, name: string): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === name
    );
  }
}
