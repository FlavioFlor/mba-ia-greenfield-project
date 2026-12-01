import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import {
  DeleteBucketCommand,
  DeleteObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { UploadCompletionFailedException } from '../common/exceptions/domain.exception';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

// The spec runs inside the Compose network — presign on the internal
// endpoint so the generated URLs are resolvable from the container itself.
process.env.S3_PUBLIC_ENDPOINT =
  process.env.S3_PUBLIC_ENDPOINT_INTERNAL ?? 'http://storage:9000';

jest.setTimeout(30000);

const FIVE_MB = 5 * 1024 * 1024;

function makeBuffer(size: number, seed: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) {
    buffer.writeUInt32BE((i * seed) >>> 0, i);
  }
  return buffer;
}

describe('StorageService (integration — real MinIO)', () => {
  let service: StorageService;
  let moduleRef;
  let rawClient: S3Client;
  let bucket: string;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(StorageService);
    const config = storageConfig();
    bucket = config.bucket;
    rawClient = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: true,
    });
  }, 30000);

  afterAll(async () => {
    for (const key of createdKeys) {
      await rawClient
        .send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
        .catch(() => undefined);
    }
    await rawClient
      .send(new DeleteBucketCommand({ Bucket: bucket }))
      .catch(() => undefined);
    await moduleRef.close();
  }, 30000);

  it('bootstraps the bucket idempotently', async () => {
    // onModuleInit already ran once during module init — running it again
    // must not throw (BucketAlreadyOwnedByYou is swallowed).
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('round-trips an object via putObject/getObject', async () => {
    const key = 'test-storage/roundtrip.txt';
    createdKeys.push(key);
    const payload = makeBuffer(1024, 7);

    await service.putObject(key, payload, 'text/plain');

    const object = await service.getObject(key);
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks)).toEqual(payload);
    expect(object.contentType).toBe('text/plain');
    expect(object.contentLength).toBe(payload.length);
  });

  it('reports object metadata via headObject', async () => {
    const key = 'test-storage/head.txt';
    createdKeys.push(key);
    await service.putObject(key, Buffer.from('hello'), 'text/plain');

    await expect(service.headObject(key)).resolves.toEqual({
      contentLength: 5,
      contentType: 'text/plain',
    });
  });

  it('returns exactly the requested byte range on a ranged getObject', async () => {
    const key = 'test-storage/range.bin';
    createdKeys.push(key);
    const payload = makeBuffer(4096, 3);
    await service.putObject(key, payload, 'application/octet-stream');

    const object = await service.getObject(key, 'bytes=100-199');
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) {
      chunks.push(Buffer.from(chunk));
    }
    const slice = Buffer.concat(chunks);
    expect(slice).toEqual(payload.subarray(100, 200));
    expect(object.contentLength).toBe(100);
  });

  it('completes a real multipart upload and serves the assembled object', async () => {
    const key = 'test-storage/multipart.bin';
    createdKeys.push(key);
    const partA = makeBuffer(FIVE_MB + 1024, 1);
    const partB = makeBuffer(FIVE_MB + 2048, 2);

    const uploadId = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    expect(uploadId).toBeTruthy();

    const uploadPart = async (partNumber: number, body: Buffer) => {
      const result = await rawClient.send(
        new UploadPartCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: body,
        }),
      );
      return { PartNumber: partNumber, ETag: result.ETag as string };
    };

    const [etagA, etagB] = await Promise.all([
      uploadPart(1, partA),
      uploadPart(2, partB),
    ]);

    await service.completeMultipartUpload(key, uploadId, [etagA, etagB]);

    const object = await service.getObject(key);
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.concat([partA, partB]));
  });

  it('accepts a PUT on a presigned part URL and its ETag completes the upload', async () => {
    const key = 'test-storage/presigned-part.bin';
    createdKeys.push(key);
    const part = makeBuffer(FIVE_MB + 512, 5);

    const uploadId = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );

    const url = await service.presignUploadPart(key, uploadId, 1);
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(part),
    });
    expect(response.status).toBe(200);
    const etag = response.headers.get('etag') as string;
    expect(etag).toBeTruthy();

    await service.completeMultipartUpload(key, uploadId, [
      { PartNumber: 1, ETag: etag },
    ]);

    const head = await service.headObject(key);
    expect(head.contentLength).toBe(part.length);
  });

  it('serves an object through a presigned GET URL', async () => {
    const key = 'test-storage/presigned-get.txt';
    createdKeys.push(key);
    const payload = Buffer.from('presigned download payload');
    await service.putObject(key, payload, 'text/plain');

    const url = await service.presignGetObject(key, {
      responseContentDisposition: 'attachment; filename="file.txt"',
      expiresIn: 60,
    });

    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
    expect(response.headers.get('content-disposition')).toContain('attachment');
  });

  it('serves an object through an internal presigned GET URL', async () => {
    const key = 'test-storage/presigned-internal.txt';
    createdKeys.push(key);
    const payload = Buffer.from('worker input payload');
    await service.putObject(key, payload, 'text/plain');

    const url = await service.presignInternalGetObject(key, 60);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
  });

  it('rejects completion with a wrong ETag', async () => {
    const key = 'test-storage/invalid-part.bin';

    const uploadId = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    const part = makeBuffer(FIVE_MB + 256, 9);
    const putResult = await rawClient.send(
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: 1,
        Body: part,
      }),
    );

    await expect(
      service.completeMultipartUpload(key, uploadId, [
        {
          PartNumber: 1,
          ETag: `"${(putResult.ETag ?? '').slice(1, -1)}-wrong"`,
        },
      ]),
    ).rejects.toBeInstanceOf(UploadCompletionFailedException);
  });
});
