import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';
import { S3_CLIENT, S3_PUBLIC_CLIENT } from './storage.tokens';

describe('StorageModule', () => {
  it('should compile with both S3 clients and the StorageService', async () => {
    const stubClient = { send: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    })
      .overrideProvider(S3_CLIENT)
      .useValue(stubClient)
      .overrideProvider(S3_PUBLIC_CLIENT)
      .useValue(stubClient)
      .compile();

    expect(moduleRef.get(StorageService)).toBeDefined();
    await moduleRef.close();
  });
});
