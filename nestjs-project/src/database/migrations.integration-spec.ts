import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Video } from '../videos/entities/video.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1796133103591 } from './migrations/1796133103591-CreateVideos';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'videos',
  'refresh_tokens',
  'verification_tokens',
  'channels',
  'users',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, RefreshToken, VerificationToken, Video],
      {
        synchronize: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1796133103591,
        ],
      },
    );

    await dataSource.initialize();

    // Sequential (children first) — concurrent CASCADE drops deadlock on
    // the foreign-key locks. DROP TABLE ... CASCADE does not remove enum
    // types, so they are dropped explicitly to keep re-runs clean.
    const dropStatements = [
      ...MANAGED_TABLES.map(
        (table) => `DROP TABLE IF EXISTS "${table}" CASCADE`,
      ),
      `DROP TABLE IF EXISTS "migrations" CASCADE`,
      `DROP TYPE IF EXISTS "videos_status_enum" CASCADE`,
      `DROP TYPE IF EXISTS "verification_tokens_type_enum" CASCADE`,
    ];
    for (const statement of dropStatements) {
      await dataSource.query(statement);
    }
  });

  afterAll(async () => {
    // The second test undoes the last migration, leaving token tables missing.
    // Re-apply so the shared DB is fully migrated when subsequent suites run.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  it('should apply all migrations and create all managed tables', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(3);

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    const tableNames = result.map((r) => r.table_name);
    expect(tableNames).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'videos',
    ]);
  });

  it('should revert the last migration and remove the videos table', async () => {
    await dataSource.undoLastMigration();

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'videos'`,
    );
    expect(result).toHaveLength(0);

    // The videos enum type is dropped by the migration's down as well.
    const enumResult = await dataSource.query<{ count: string }[]>(
      `SELECT COUNT(*)::text AS count FROM pg_type WHERE typname = 'videos_status_enum'`,
    );
    expect(Number(enumResult[0].count)).toBe(0);

    // Earlier migrations remain applied.
    const remaining = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['users', 'channels', 'refresh_tokens', 'verification_tokens']],
    );
    expect(remaining.map((r) => r.table_name).sort()).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
    ]);
  });
});
