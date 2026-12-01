import { DataSource, Repository } from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { Channel } from '../../channels/entities/channel.entity';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import {
  createTestDataSource,
  cleanAllTables,
} from '../../test/create-test-data-source';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

const TEN_GB = 10 * 1024 * 1024 * 1024;

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channelRepository: Repository<Channel>;
  let userRepository: Repository<User>;
  let userId: string;
  let channelId: string;
  let counter = 0;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
    channelRepository = dataSource.getRepository(Channel);
    userRepository = dataSource.getRepository(User);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    counter += 1;
    const email = `video-owner-${counter}@example.com`;
    const user = await userRepository.save(
      userRepository.create({ email, password: 'hashed-password' }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `owner${counter}`,
        nickname: `owner${counter}`,
        user_id: user.id,
      }),
    );
    userId = user.id;
    channelId = channel.id;
  });

  function makeVideo(overrides: Partial<Video> = {}): Video {
    const suffix = String(Date.now() % 100000).padStart(5, '0');
    return videoRepository.create({
      url_id: `vid${String(counter).padStart(3, '0')}${suffix}`,
      channel_id: channelId,
      title: 'Test video',
      file_name: 'test.mp4',
      file_size: 1024,
      content_type: 'video/mp4',
      storage_key: `videos/test/original.mp4`,
      ...overrides,
    });
  }

  it('persists with status defaulting to draft', async () => {
    const saved = await videoRepository.save(makeVideo());

    expect(saved.status).toBe(VideoStatus.DRAFT);
    const reloaded = await videoRepository.findOneBy({ id: saved.id });
    expect(reloaded?.status).toBe('draft');
  });

  it('rejects a status outside the enum vocabulary', async () => {
    const video = makeVideo();
    await videoRepository.save(video);

    await expect(
      videoRepository.update(video.id, {
        status: 'bogus' as unknown as VideoStatus,
      }),
    ).rejects.toThrow();
  });

  it('rejects a duplicate url_id', async () => {
    const urlId = 'duplicated01'.slice(0, 11); // 11 chars, column limit
    await videoRepository.save(makeVideo({ url_id: urlId }));

    await expect(
      videoRepository.save(makeVideo({ url_id: urlId })),
    ).rejects.toThrow();
  });

  it('enforces the channel foreign key', async () => {
    await expect(
      videoRepository.save(
        makeVideo({ channel_id: '00000000-0000-0000-0000-000000000000' }),
      ),
    ).rejects.toThrow();
  });

  it('round-trips a 10GiB file_size as a number', async () => {
    const saved = await videoRepository.save(makeVideo({ file_size: TEN_GB }));

    const reloaded = await videoRepository.findOneBy({ id: saved.id });
    expect(reloaded?.file_size).toBe(TEN_GB);
    expect(typeof reloaded?.file_size).toBe('number');
  });

  it('persists nullable processing columns as null', async () => {
    const saved = await videoRepository.save(makeVideo());

    const reloaded = await videoRepository.findOneBy({ id: saved.id });
    expect(reloaded?.thumbnail_key).toBeNull();
    expect(reloaded?.upload_id).toBeNull();
    expect(reloaded?.duration_seconds).toBeNull();
    expect(reloaded?.metadata).toBeNull();
    expect(reloaded?.error_message).toBeNull();
  });

  it('persists metadata jsonb and processing fields', async () => {
    const metadata = {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      bit_rate: 4523156,
      video: { codec_name: 'h264', width: 320, height: 240 },
      audio: { codec_name: 'aac', sample_rate: 44100, channels: 2 },
    };
    const saved = await videoRepository.save(
      makeVideo({
        status: VideoStatus.READY,
        duration_seconds: 12.5,
        metadata,
        thumbnail_key: 'videos/test/thumbnail.jpg',
        upload_id: 'upload-session-1',
      }),
    );

    const reloaded = await videoRepository.findOneBy({ id: saved.id });
    expect(reloaded?.duration_seconds).toBeCloseTo(12.5, 2);
    expect(reloaded?.metadata).toEqual(metadata);
    expect(reloaded?.thumbnail_key).toBe('videos/test/thumbnail.jpg');
    expect(reloaded?.upload_id).toBe('upload-session-1');
  });

  it('resolves the owning channel relation', async () => {
    const saved = await videoRepository.save(makeVideo());

    const reloaded = await videoRepository.findOne({
      where: { id: saved.id },
      relations: { channel: true },
    });
    expect(reloaded?.channel.id).toBe(channelId);
    expect(reloaded?.channel.user_id).toBe(userId);
  });
});
