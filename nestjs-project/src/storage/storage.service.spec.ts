import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { Readable } from 'node:stream';
import {
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  GetObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { UploadCompletionFailedException } from '../common/exceptions/domain.exception';
import { StorageService } from './storage.service';
import { S3_CLIENT, S3_PUBLIC_CLIENT } from './storage.tokens';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async () => 'http://presigned.example/signed'),
}));

describe('StorageService', () => {
  let service: StorageService;
  let internalClient: { send: jest.Mock };
  let publicClient: { send: jest.Mock };

  beforeEach(async () => {
    const presigner = jest.requireMock('@aws-sdk/s3-request-presigner');
    presigner.getSignedUrl.mockClear();

    internalClient = { send: jest.fn() };
    publicClient = { send: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
      ],
      providers: [
        StorageService,
        { provide: S3_CLIENT, useValue: internalClient },
        { provide: S3_PUBLIC_CLIENT, useValue: publicClient },
      ],
    }).compile();

    service = moduleRef.get(StorageService);
  });

  describe('ensureBucket (onModuleInit)', () => {
    it('creates the bucket idempotently', async () => {
      internalClient.send.mockResolvedValue({});

      await service.onModuleInit();

      expect(internalClient.send).toHaveBeenCalledTimes(1);
      expect(internalClient.send.mock.calls[0][0].constructor).toBe(
        CreateBucketCommand,
      );
    });

    it('is idempotent when the bucket already exists', async () => {
      internalClient.send.mockImplementation((command) => {
        if (command.constructor === CreateBucketCommand) {
          const error = new Error('bucket exists') as Error & { name: string };
          error.name = 'BucketAlreadyOwnedByYou';
          return Promise.reject(error);
        }
        return Promise.resolve({});
      });

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(internalClient.send).toHaveBeenCalledTimes(1);
    });

    it('propagates unexpected bucket errors', async () => {
      internalClient.send.mockRejectedValue(new Error('connection refused'));

      await expect(service.onModuleInit()).rejects.toThrow(
        'connection refused',
      );
    });
  });

  describe('createMultipartUpload', () => {
    it('returns the storage upload id', async () => {
      internalClient.send.mockResolvedValue({ UploadId: 'upload-123' });

      await expect(
        service.createMultipartUpload('videos/abc/original.mp4', 'video/mp4'),
      ).resolves.toBe('upload-123');
    });

    it('throws when storage does not return an upload id', async () => {
      internalClient.send.mockResolvedValue({});

      await expect(
        service.createMultipartUpload('videos/abc/original.mp4', 'video/mp4'),
      ).rejects.toThrow('upload id');
    });
  });

  describe('presigning', () => {
    it('presigns part uploads on the internal client', async () => {
      const { getSignedUrl } = jest.requireMock(
        '@aws-sdk/s3-request-presigner',
      );

      await service.presignUploadPart('key', 'upload-123', 4);

      expect(getSignedUrl).toHaveBeenCalledTimes(1);
      const [client, command] = getSignedUrl.mock.calls[0];
      expect(client).toBe(internalClient);
      expect(command.constructor).toBe(UploadPartCommand);
      expect(command.input.PartNumber).toBe(4);
      expect(command.input.UploadId).toBe('upload-123');
    });

    it('presigns client-facing GET URLs on the public client', async () => {
      const { getSignedUrl } = jest.requireMock(
        '@aws-sdk/s3-request-presigner',
      );

      await service.presignGetObject('key', {
        responseContentDisposition: 'attachment; filename="v.mp4"',
      });

      const [client, command] = getSignedUrl.mock.calls[0];
      expect(client).toBe(publicClient);
      expect(command.constructor).toBe(GetObjectCommand);
      expect(command.input.ResponseContentDisposition).toBe(
        'attachment; filename="v.mp4"',
      );
    });

    it('presigns worker GET URLs on the internal client', async () => {
      const { getSignedUrl } = jest.requireMock(
        '@aws-sdk/s3-request-presigner',
      );

      await service.presignInternalGetObject('key');

      const [client, command] = getSignedUrl.mock.calls[0];
      expect(client).toBe(internalClient);
      expect(command.constructor).toBe(GetObjectCommand);
    });
  });

  describe('completeMultipartUpload', () => {
    it('maps NoSuchUpload to the domain error', async () => {
      const error = new Error('no such upload') as Error & { name: string };
      error.name = 'NoSuchUpload';
      internalClient.send.mockRejectedValue(error);

      await expect(
        service.completeMultipartUpload('key', 'upload-123', [
          { PartNumber: 1, ETag: '"etag-1"' },
        ]),
      ).rejects.toBeInstanceOf(UploadCompletionFailedException);
    });

    it('maps InvalidPart to the domain error', async () => {
      const error = new Error('invalid part') as Error & { name: string };
      error.name = 'InvalidPart';
      internalClient.send.mockRejectedValue(error);

      await expect(
        service.completeMultipartUpload('key', 'upload-123', [
          { PartNumber: 1, ETag: '"etag-wrong"' },
        ]),
      ).rejects.toBeInstanceOf(UploadCompletionFailedException);
    });

    it('propagates unexpected storage errors', async () => {
      internalClient.send.mockRejectedValue(new Error('boom'));

      await expect(
        service.completeMultipartUpload('key', 'upload-123', [
          { PartNumber: 1, ETag: '"etag-1"' },
        ]),
      ).rejects.toThrow('boom');
    });

    it('sends the completed parts to storage', async () => {
      internalClient.send.mockResolvedValue({});

      await service.completeMultipartUpload('key', 'upload-123', [
        { PartNumber: 1, ETag: '"etag-1"' },
        { PartNumber: 2, ETag: '"etag-2"' },
      ]);

      const command = internalClient.send.mock.calls[0][0];
      expect(command.constructor).toBe(CompleteMultipartUploadCommand);
      expect(command.input.MultipartUpload.Parts).toEqual([
        { PartNumber: 1, ETag: '"etag-1"' },
        { PartNumber: 2, ETag: '"etag-2"' },
      ]);
    });
  });

  describe('headObject', () => {
    it('returns size and content type with defaults applied', async () => {
      internalClient.send.mockResolvedValue({
        ContentLength: 2048,
        ContentType: 'video/mp4',
      });

      await expect(service.headObject('key')).resolves.toEqual({
        contentLength: 2048,
        contentType: 'video/mp4',
      });

      internalClient.send.mockResolvedValue({});
      await expect(service.headObject('key')).resolves.toEqual({
        contentLength: 0,
        contentType: 'application/octet-stream',
      });
    });
  });

  describe('getObject', () => {
    it('returns the body stream with the response info', async () => {
      const stream = Readable.from([Buffer.from('data')]);
      internalClient.send.mockResolvedValue({
        Body: stream,
        ContentLength: 4,
        ContentType: 'video/mp4',
      });

      const result = await service.getObject('key', 'bytes=0-3');
      expect(result.stream).toBe(stream);
      expect(result.contentLength).toBe(4);
      expect(result.contentType).toBe('video/mp4');
      expect(internalClient.send.mock.calls[0][0].input.Range).toBe(
        'bytes=0-3',
      );
    });

    it('throws when storage returns no body', async () => {
      internalClient.send.mockResolvedValue({});

      await expect(service.getObject('key')).rejects.toThrow('no body');
    });
  });

  describe('putObject', () => {
    it('sends the body and content type', async () => {
      internalClient.send.mockResolvedValue({});
      const body = Buffer.from('thumb');

      await service.putObject('key', body, 'image/jpeg');

      const command = internalClient.send.mock.calls[0][0];
      expect(command.input.Body).toBe(body);
      expect(command.input.ContentType).toBe('image/jpeg');
    });
  });
});
