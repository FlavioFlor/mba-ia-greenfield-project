---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-01T09:53:31-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-01T10:11:22-03:00"
  docs/phases/phase-02-auth/context.md: "2026-12-01T09:53:31-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete video upload and processing pipeline — draft pre-registration at upload initiation, browser-direct 10GB multipart uploads to object storage, asynchronous processing by a dedicated FFmpeg worker (metadata extraction + automatic thumbnail), a unique short URL per video, HTTP-range streaming, and download delivery — together with the new infrastructure (MinIO, Redis, worker) running via Docker Compose.

---

## Step Implementations

### SI-03.1 — Dependencies, Infra Services, and Config Namespaces

**Description:** Install all Phase 03 production dependencies, add the Redis, MinIO, and video-worker services to Docker Compose, install FFmpeg in the dev image, and create the `storage` and `queue` config namespaces following the Phase 01 `registerAs` pattern.

**Technical actions:**

- Install production dependencies in nestjs-project: `bullmq@^6.7.10`, `@nestjs/bullmq@^11.0.5` (v11 pinned deliberately — the newest CommonJS release; v12 is ESM-only and breaks the Jest 30 CJS test runtime, see TD-01), `@aws-sdk/client-s3@^3.1182.0`, `@aws-sdk/s3-request-presigner@^3.1182.0`, `nanoid@^3.3.8` (v3 pinned deliberately — last CommonJS release; see TD-08)
- Update `Dockerfile.dev` — add `ffmpeg` to the `apt install` list (Debian slim base ships ffmpeg 5.x with ffprobe). The same image serves `nestjs-api` and `video-worker` (TD-05); in dev it also lets integration/e2e suites run the real binaries
- Add services to `nestjs-project/compose.yaml`:
  - `redis` — image `redis:7-alpine`, command `redis-server --maxmemory-policy noeviction` (BullMQ production requirement), port `6379:6379`, healthcheck `redis-cli ping`
  - `storage` - MinIO (S3-compatible). The upstream registries no longer serve anonymous pulls (`minio/minio` on Docker Hub and `quay.io/minio/minio` both refuse), so the Compose file uses `bitnamilegacy/minio` (Bitnami's packaging of upstream MinIO). Ports `9000:9000` (S3 API) and `9001:9001` (console), environment `MINIO_ROOT_USER=streamtube` / `MINIO_ROOT_PASSWORD=streamtube` plus `MINIO_API_CORS_ALLOW_ORIGIN=*` (server-level CORS for browser-direct uploads — the S3 bucket-CORS API is not implemented by current MinIO), a named volume for `/bitnami`, healthcheck via `curl -f http://localhost:9000/minio/health/live`
  - `video-worker` - same build as `nestjs-api` (Dockerfile.dev), command waits for `node_modules` then runs the worker in watch mode, `restart: unless-stopped`, `depends_on` redis (healthy) + storage (healthy) + db (healthy)
  - `nestjs-api` gains `depends_on` entries for `redis` and `storage`
- Create `src/config/storage.config.ts` - `registerAs('storage', ...)` reading `S3_ENDPOINT` (string, default `'http://storage:9000'` - internal Docker endpoint), `S3_PUBLIC_ENDPOINT` (string, default `'http://localhost:9000'` - endpoint resolvable by clients outside Docker, used only for presigning client-facing URLs per TD-04), `S3_REGION` (string, default `'us-east-1'`), `S3_ACCESS_KEY` (string, default `'streamtube'`), `S3_SECRET_KEY` (string, default `'streamtube'`), `S3_BUCKET` (string, default `'streamtube'`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`)
- Update `src/config/env.validation.ts` — add all new variables to the Joi schema (all with defaults; none required). Update `.env.example` with the new variables and Compose-compatible defaults; append the same keys to the local `.env`
- Add npm scripts: `start:worker:dev` (`node --watch -r ts-node/register/transpile-only src/worker/main.ts` — no `dist/` writes, so a watching API dev server and the worker never collide on the build output) and `start:worker` (`node dist/worker/main`)

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` brings up `db`, `mailpit`, `redis`, `storage`, `nestjs-api`, and `video-worker`; `redis` and `storage` report healthy
- `docker compose exec redis redis-cli ping` returns `PONG`; `docker compose exec storage mc ready local` succeeds
- The existing application still boots and the existing E2E test (`GET /` returns 200) still passes with the new env variables in place
- `docker compose exec nestjs-api ffmpeg -version` and `ffprobe -version` print version banners (binaries present in the dev image)

---

### SI-03.2 — Storage Module (S3 Clients, Bucket Bootstrap, Object Operations)

**Description:** Create the shared `StorageModule` that owns all S3 communication: two provisioned `S3Client`s (internal endpoint for object operations and worker input presigning; public endpoint for client-facing presigned URLs), idempotent bucket bootstrap with CORS, multipart orchestration, object read/write, and presigning.

**Technical actions:**

- Create `src/storage/storage.module.ts` — `@Global()` module providing `S3_CLIENT` (internal endpoint, `forcePathStyle: true`) and `S3_PUBLIC_CLIENT` (public endpoint, `forcePathStyle: true`) via `useFactory` injecting `storageConfig.KEY`, plus `StorageService`; export `StorageService` (global module avoids re-import boilerplate in both the API and worker graphs, mirroring how `ConfigModule` is global)
- Create `src/storage/storage.service.ts` — `StorageService` injecting `S3_CLIENT` and `S3_PUBLIC_CLIENT`:
  - `onModuleInit(): Promise<void>` — idempotent bootstrap: `CreateBucketCommand` (catch error with name `BucketAlreadyOwnedByYou` and proceed). Browser-direct part uploads rely on server-level CORS (`MINIO_API_CORS_ALLOW_ORIGIN` on the storage service — current MinIO releases answer the S3 bucket-CORS API with `NotImplemented`, so no `PutBucketCors` call is made; on real S3 the bucket CORS policy with `ExposeHeaders: ['ETag']` would be applied via infrastructure tooling)
  - `createMultipartUpload(key: string, contentType: string): Promise<string>` → returns the S3 `UploadId`
  - `presignUploadPart(key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string>` — `getSignedUrl` over `UploadPartCommand` **without** `Body`
  - `completeMultipartUpload(key: string, uploadId: string, parts: Array<{ part_number: number; etag: string }>): Promise<void>` — maps S3 error names `NoSuchUpload`/`InvalidPart` to a thrown `UploadCompletionFailedException`
  - `headObject(key): Promise<{ contentLength: number; contentType: string }>`
  - `getObject(key: string, range?: string): Promise<{ stream: Readable; contentLength: number; contentType: string }>` — passes `Range` through to S3
  - `putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void>`
  - `presignGetObject(key: string, options: { responseContentDisposition?: string; expiresIn: number }): Promise<string>` — signs on `S3_PUBLIC_CLIENT` for client-facing URLs (TD-04)
  - `presignInternalGetObject(key: string, expiresIn: number): Promise<string>` — signs on `S3_CLIENT` (internal endpoint) for worker-side ffmpeg/ffprobe inputs (TD-07)
- Create domain exception `UploadCompletionFailedException` (`UPLOAD_COMPLETION_FAILED`, 409) in `src/common/exceptions/domain.exception.ts`
- Register `StorageModule` in `AppModule.imports`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with both S3 clients and StorageService wiring |
| `src/storage/storage.service.integration-spec.ts` | Integration | Against real MinIO: bootstrap creates the bucket (idempotent on second call), `putObject`/`getObject` round-trip returns identical bytes, `headObject` reports size and content type, ranged `getObject` returns the requested slice, presigned part URL accepts a real `UploadPartCommand`-equivalent PUT via fetch, presigned GET (public client) returns the object via fetch, `completeMultipartUpload` with a wrong ETag raises `UploadCompletionFailedException` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Booting the app against a fresh MinIO creates the `streamtube` bucket; booting again does not fail (idempotent bootstrap)
- A part PUT to a presigned URL (signed for a live multipart session) stores the part and its ETag is accepted by `completeMultipartUpload`
- `getObject` with `Range: bytes=0-99` returns exactly 100 bytes; `headObject` returns the full size
- Presigned GET URLs signed on the public client resolve via HTTP fetch against the internal endpoint when the public endpoint is pointed at it in the test environment
- All integration assertions run against the real Compose `storage` service — no mocks

---

### SI-03.3 — Video Entity, url_id Generation, and Migration

**Description:** Create the `Video` entity with the four-state status enum, the nanoid-based `url_id` generator, and the migration creating the `videos` table linked to `channels`.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with columns per the Data Model spec: `id` (uuid PK), `url_id` (varchar(11), unique, not null), `channel_id` (uuid FK → channels), `title` (varchar(100)), `status` (PG enum `video_status`: `draft`/`processing`/`ready`/`error`, default `draft`), `file_name` (varchar(255)), `file_size` (bigint with a number transformer — pg returns bigint as string), `content_type` (varchar(100)), `storage_key` (varchar(500)), `thumbnail_key` (varchar(500), nullable), `upload_id` (varchar(200), nullable), `duration_seconds` (real, nullable), `metadata` (jsonb, nullable), `error_message` (varchar(500), nullable), `created_at`/`updated_at` (auto columns). `@ManyToOne(() => Channel)` + `@JoinColumn({ name: 'channel_id' })`; `@Index(['channel_id'])`
- Create `src/videos/video.types.ts` — `VideoStatus` union and `VideoMetadata` interface (the distilled ffprobe shape: format_name, bit_rate, video { codec_name, width, height, r_frame_rate }, audio { codec_name, sample_rate, channels })
- Create `src/videos/url-id.util.ts` — `generateVideoUrlId(): string` via nanoid `customAlphabet` (alphanumeric, 11 chars) per TD-08
- Create `src/videos/videos.constants.ts` — `VIDEO_MAX_FILE_SIZE` (10 GiB), `VIDEO_PART_SIZE` (16 MiB), `ALLOWED_VIDEO_CONTENT_TYPES` (map of content type → file extension: `video/mp4`→`mp4`, `video/webm`→`webm`, `video/quicktime`→`mov`, `video/x-matroska`→`mkv`), `VIDEO_PROCESSING_QUEUE` (`'video-processing'`), processing job options (`attempts: 3`, exponential backoff 5s, `removeOnComplete: true`, `removeOnFail: false`)
- Generate migration via `npm run migration:generate -- src/database/migrations/CreateVideos` and review: `CREATE TYPE video_status`, `CREATE TABLE videos` with the unique index on `url_id`, the FK to `channels(id)`, and the `channel_id` index; `down` reverses both
- Update `src/test/create-test-data-source.ts` — add `videos` to `cleanAllTables()` (deleted before `channels`) and add `Video` to the test entity arrays
- Update `src/database/migrations.integration-spec.ts` — expect 3 migrations and include `videos` in the managed tables list

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/url-id.util.spec.ts` | Unit | Generated ids are 11 chars, alphanumeric-only (no `-`/`_`), unique across 10k generations |
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique `url_id` constraint rejects duplicates; `status` defaults to `draft` and rejects values outside the enum; FK requires an existing channel; `file_size` round-trips as a number for 10GB-scale values; nullable columns (`thumbnail_key`, `upload_id`, `duration_seconds`, `metadata`, `error_message`) persist null |
| `src/database/migrations.integration-spec.ts` | Integration | (updated) `runMigrations` applies 3 migrations; `videos` exists afterwards; `undoLastMigration` drops it |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with the `video_status` enum, unique index on `url_id`, FK to `channels`, and `channel_id` index; `migration:revert` reverses it cleanly
- Inserting two videos with the same `url_id` fails with a unique constraint violation
- `file_size` of 10 GiB (10737418240) persists and reads back as the same number (bigint transformer)
- A video row cannot reference a non-existent channel (FK violation)

---

### SI-03.4 — Upload Initiation (Draft Pre-Registration + Multipart Session)

**Description:** Implement the endpoint that starts an upload: it validates size/content type, pre-registers the video as a `draft` owned by the user's channel, derives the storage key, and opens the S3 multipart session. Also implement the owner-facing `GET /videos/:id` status endpoint used for polling.

**Technical actions:**

- Create `src/videos/dto/initiate-upload.dto.ts` — `InitiateUploadDto` with `title` (`@IsString @IsNotEmpty @MaxLength(100)`), `file_name` (`@IsString @IsNotEmpty @MaxLength(255)`), `file_size` (`@IsInt @Min(1)`), `content_type` (`@IsString @IsNotEmpty @IsIn(Object.keys(ALLOWED_VIDEO_CONTENT_TYPES))`)
- Create domain exceptions in `src/common/exceptions/domain.exception.ts`: `FileTooLargeException` (`FILE_TOO_LARGE`, 413), `UnsupportedVideoTypeException` (`UNSUPPORTED_MEDIA_TYPE`, 415), `VideoNotFoundException` (`VIDEO_NOT_FOUND`, 404)
- Create `src/videos/videos.service.ts` — `VideosService` injecting `Repository<Video>`, `Repository<Channel>` (via `ChannelsModule`'s exported `TypeOrmModule`), and `StorageService`:
  - `initiateUpload(userId: string, dto: InitiateUploadDto): Promise<InitiateUploadResult>` — validate `file_size <= VIDEO_MAX_FILE_SIZE` (else `FileTooLargeException`); look up the user's channel (else `VideoNotFoundException`); build the storage key `videos/{uuid}/original.{ext}` with the extension derived from `ALLOWED_VIDEO_CONTENT_TYPES` (never from `file_name`); generate `url_id` (regenerate on unique collision); save the `draft` row; call `storage.createMultipartUpload`; persist the returned `upload_id`; return the draft plus `part_size` and computed `parts_count` (`ceil(file_size / part_size)`). On storage failure after the row is saved, delete the row (compensation) and re-throw
  - `getOwnedVideo(userId: string, videoId: string): Promise<Video>` — loads the video joined with its channel's `user_id`; missing row or non-owner → `VideoNotFoundException` (does not reveal ownership)
- Create `src/videos/videos.controller.ts` — `@ApiTags('videos')` `@Controller('videos')` with class-level `@Throttle({ default: { limit: 60, ttl: 60000 } })` (streaming drives multiple range requests per playback — the inherited 10/min default would break it):
  - `@Post() initiateUpload(@CurrentUser() user, @Body() dto)` → 201 with `{ id, url_id, title, status, file_name, file_size, content_type, upload_id, part_size, parts_count, created_at, updated_at }`
  - `@Get(':id') getVideo(@CurrentUser() user, @Param('id') id)` → 200 with the owner view `{ id, url_id, title, status, file_name, file_size, content_type, duration_seconds, metadata, error_message, created_at, updated_at }` (internal `storage_key`/`upload_id` omitted)
- Create `src/videos/videos.module.ts` — `TypeOrmModule.forFeature([Video])`, imports `ChannelsModule` (for the Channel repository) and `StorageModule`; provides/exports `VideosService`; register in `AppModule.imports`
- Swagger decorators per project convention: `@ApiBearerAuth('access-token')` on both routes, `@ApiOperation`, `@ApiResponse` referencing `ApiErrorEnvelope` for 400/401/404/413/415

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `initiateUpload`: rejects oversized files (413), rejects non-whitelisted content types (415) before touching storage, derives the extension from the whitelist (not from `file_name`), saves a `draft` with generated `url_id`, persists the multipart `upload_id`, returns part size and count; compensation deletes the row when storage fails; `getOwnedVideo`: 404 for missing and non-owned videos |
| `src/videos/videos.service.integration-spec.ts` | Integration | Against real DB + MinIO: a draft row is persisted for the user's channel with a live multipart session in MinIO; `url_id` is unique; compensating path leaves no row when the storage call fails |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with TypeOrm, Channels, Storage wiring |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` returns 201 with draft fields and `upload_id`; 401 without a token; 413 for >10GB; 415 for a non-whitelisted content type; 400 for invalid bodies; `GET /videos/:id` returns 200 for the owner and 404 for another user's video |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- An authenticated `POST /videos` with a valid body persists a `draft` row owned by the caller's channel and returns the multipart session parameters (`upload_id`, `part_size`, `parts_count`) — the API has not received a single byte of video data
- `file_size > 10 GiB` returns 413 `FILE_TOO_LARGE` without creating a row or a multipart session
- A non-whitelisted `content_type` returns 415 `UNSUPPORTED_MEDIA_TYPE`
- `GET /videos/:id` returns the draft's status to the owner and 404 `VIDEO_NOT_FOUND` to anyone else
- The storage key extension comes from the content-type whitelist, so a `file_name` like `../../evil.mp4` cannot influence the stored key

---

### SI-03.5 — Part URL Signing, Upload Completion, and Job Enqueueing

**Description:** Implement the second and third steps of the upload protocol: batch presigning of part URLs for the browser's direct PUTs, and completion — which finalizes the multipart upload in storage, flips the status to `processing`, and enqueues the processing job on the BullMQ queue.

**Technical actions:**

- Register the queue producer: `BullModule.forRootAsync` in `AppModule` (injecting `queueConfig.KEY`, `connection: { host, port }`) and `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` in `VideosModule`; inject with `@InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly videoQueue: Queue`
- Create `src/videos/dto/presign-upload-parts.dto.ts` — `PresignUploadPartsDto` with `part_numbers: number[]` (`@ArrayMinSize(1) @ArrayMaxSize(128)`, each `@IsInt @Min(1) @Max(10000)`)
- Create `src/videos/dto/complete-upload.dto.ts` — `CompleteUploadDto` with `parts: Array<{ part_number: number; etag: string }>` (`@ArrayMinSize(1)`, each part `@IsInt @Min(1) @Max(10000)` + `@IsString @IsNotEmpty` etag)
- Create domain exception `InvalidVideoStateException` (`INVALID_VIDEO_STATE`, 409) in `domain.exception.ts`
- Extend `VideosService`:
  - `presignUploadParts(userId, videoId, dto): Promise<{ upload_id, part_size, urls }>` — load owned video; require `status === 'draft'` and a non-null `upload_id` (else `InvalidVideoStateException`); validate `part_number <= parts_count` for the video's `file_size`; sign each part number via `storage.presignUploadPart` (1h expiry); return URLs mapped by part number
  - `completeUpload(userId, videoId, dto): Promise<{ id, url_id, status }>` — load owned video; require `draft` state (else `InvalidVideoStateException`); sort parts ascending by `part_number` and call `storage.completeMultipartUpload` (S3 errors map to `UploadCompletionFailedException`); update the row to `status = 'processing'` with `upload_id = null`; enqueue `videoQueue.add('process', { videoId }, job options from constants)` — if the enqueue fails (Redis unavailable), compensate by reverting the row to `draft` and re-throw a `StorageUnavailableException`-style 503 domain error (`QUEUE_UNAVAILABLE`) so the client can retry completion
- Add controller routes: `@Post(':id/upload/parts')` → 200 `{ upload_id, part_size, urls }`; `@Post(':id/upload/complete')` with `@HttpCode(HttpStatus.ACCEPTED)` → `{ id, url_id, status: 'processing' }`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | (extended) `presignUploadParts`: 409 on non-draft, 409 when `upload_id` is null, part numbers above `parts_count` rejected, signs exactly the requested part numbers; `completeUpload`: calls storage completion with parts sorted ascending, flips status to `processing`, clears `upload_id`, adds the job with the configured attempts/backoff, compensates back to `draft` and throws when the queue rejects |
| `src/videos/videos.service.integration-spec.ts` | Integration | (extended) Full real multipart flow against MinIO + real Redis queue: create session → upload real parts via SDK `UploadPartCommand` → `presignUploadParts` URLs accept real PUTs → `completeUpload` finalizes the object in MinIO (object readable via `getObject`), the row is `processing` with `upload_id` null, and the job is waiting in the Redis queue (asserted via `queue.getWaiting()`); completing a video twice returns 409 `INVALID_VIDEO_STATE`; a wrong-ETag completion returns 409 `UPLOAD_COMPLETION_FAILED` |
| `test/videos.e2e-spec.ts` | E2E | (extended) HTTP flow with a real 2-part upload through presigned URLs: 200 on parts signing, 202 on complete, `GET /videos/:id` shows `processing`; 409 on re-complete; 404/409 error paths |

**Dependencies:** SI-03.4

**Acceptance criteria:**

- A browser-style client (simulated in tests by direct PUTs to the presigned URLs) uploads a video in 16MiB parts to MinIO without the API receiving any file bytes
- `POST /videos/:id/upload/complete` with the collected ETags returns 202, the object exists in MinIO at the derived storage key, the row status is `processing`, and a job `{ videoId }` is waiting in the `video-processing` queue
- Signing parts or completing a video that is not in `draft` (already completed, or nonexistent) returns 409 `INVALID_VIDEO_STATE` / 404 `VIDEO_NOT_FOUND` respectively
- Completing with a wrong or stale ETag surfaces 409 `UPLOAD_COMPLETION_FAILED`
- If Redis is unavailable at completion time, the row reverts to `draft` (no stuck `processing` without a job) and the API responds 503 `QUEUE_UNAVAILABLE`

---

### SI-03.6 — Video Processing Worker (Processor, ffprobe/ffmpeg, Failure Policy)

**Description:** Implement the worker that consumes the `video-processing` queue: it presigns the video's URL on the internal endpoint as the ffmpeg/ffprobe input, extracts duration/metadata via ffprobe, extracts the thumbnail via ffmpeg, uploads the thumbnail to storage, and flips the video to `ready` — or to `error` when the job exhausts its attempts. Includes the standalone worker application entrypoint and the worker-only module graph.

**Technical actions:**

- Create `src/video-processing/media-process.util.ts` — spawn wrappers per TD-06/TD-07:
  - `runCommand(command: string, args: string[], options: { timeoutMs: number }): Promise<string>` — `child_process.spawn` without shell, collects stdout, rejects with stderr on non-zero exit, kills the child on timeout (SIGTERM → SIGKILL)
  - `probeVideo(input: string): Promise<VideoMetadata & { durationSeconds: number }>` — runs `ffprobe -v error -print_format json -show_format -show_streams <input>`, parses stdout JSON, distills format/audio/video stream fields, reads `duration` from `format.duration` (decimal string → number)
  - `extractThumbnail(input: string, outputPath: string): Promise<void>` — runs `ffmpeg -y -ss 1 -i <input> -frames:v 1 -vf scale=640:-2 -q:v 2 <outputPath>` (TD-11)
- Create `src/video-processing/video-processing.service.ts` — `VideoProcessingService` injecting `Repository<Video>` (via `TypeOrmModule.forFeature([Video])`) and `StorageService`:
  - `process(videoId: string): Promise<void>` — load the video (404-safe: missing row logs and returns — the job is done); tolerate `status ∈ {draft, processing, ready}` (idempotent reprocessing per TD-10); presign the internal GET URL for `storage_key`; `probeVideo` → `duration_seconds` + `metadata`; `extractThumbnail` to a temp path (`os.tmpdir()` + video id); `putObject(thumbnailKey, buffer, 'image/jpeg')`; update the row to `ready` with `duration_seconds`, `metadata`, `thumbnail_key`, clearing `error_message`; remove the temp file in a `finally`. Errors propagate (BullMQ schedules the retry)
  - `markAsError(videoId: string, message: string): Promise<void>` — sets `status = 'error'` and `error_message` (truncated to 500 chars)
  - Final-failure handling: the processor consults the job's attempt budget — on the last attempt, the catch path calls `markAsError` before rethrowing (equivalently via the BullMQ worker `failed` event when `attemptsMade >= attempts`; implemented with the API available in the installed `@nestjs/bullmq` version)
- Create `src/video-processing/video-processor.ts` — `@Processor(VIDEO_PROCESSING_QUEUE)` with `@Process()` delegating to `VideoProcessingService.process(job.data.videoId)`; concurrency 1 (CPU-bound)
- Create `src/video-processing/video-processing.module.ts` — `TypeOrmModule.forFeature([Video])`, `StorageModule`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, providers `VideoProcessingService` + `VideoProcessor`. **This module is imported only by the worker app — never by `AppModule`** (TD-05 structural guarantee)
- Create `src/worker/worker-app.module.ts` — `ConfigModule.forRoot` (same Joi validation), `TypeOrmModule.forRootAsync` (same factory as AppModule), `StorageModule`, `BullModule.forRootAsync`, `VideoProcessingModule`
- Create `src/worker/main.ts` — `NestFactory.createApplicationContext(WorkerAppModule)` with `enableShutdownHooks()`; logs readiness; on SIGTERM the app closes and BullMQ workers drain
- Compose `video-worker` service wired to `npm run start:worker:dev` (already declared in SI-03.1; this SI makes the entrypoint real)
- Add a guard test asserting the separation of graphs: the API `AppModule` does **not** resolve `VideoProcessor` (accidental import would start processing inside the API)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/video-processing/media-process.util.spec.ts` | Unit | `runCommand` resolves with stdout for a successful command, rejects with stderr for non-zero exit, kills long-running children on timeout |
| `src/video-processing/media-process.util.integration-spec.ts` | Integration | Real binaries: generates a synthetic 2s testsrc MP4 in `beforeAll` (ffmpeg lavfi per library-refs), `probeVideo` returns duration ≈ 2s plus codec/size metadata, `extractThumbnail` writes a non-empty JPEG |
| `src/video-processing/video-processing.service.spec.ts` | Unit | `process`: loads the video, presigns the internal URL, probes, extracts the thumbnail, uploads it, and updates to `ready` with metadata/duration/thumbnail_key; a probe failure propagates; missing video resolves silently; `markAsError` sets status and message |
| `src/video-processing/video-processing.service.integration-spec.ts` | Integration | Full real processing against Compose infra: uploads a synthetic MP4 to MinIO, seeds a `processing` row, runs `process` — row becomes `ready` with duration ≈ 2s, jsonb metadata populated, and a real JPEG object exists at the thumbnail key; re-running `process` on the same video succeeds (idempotent) |
| `src/worker/worker-app.module.spec.ts` | Unit | Worker module graph compiles and resolves `VideoProcessor` and `VideoProcessingService` |
| `src/app.module.spec.ts` (or existing equivalent) | Unit | `AppModule` resolves without registering `VideoProcessor` — the API never consumes jobs |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- With a job in the queue, the worker container (or an in-process worker in tests) processes it: the video row transitions `processing → ready` with `duration_seconds`, `metadata`, and `thumbnail_key` populated, and the thumbnail object is readable from MinIO
- ffprobe/ffmpeg read the video over the internal presigned URL — no full-file download occurs (the input argument is an HTTP URL; no temp video file is created)
- A job whose processing fails is retried by BullMQ per the configured backoff while the row stays `processing`; after the final attempt the row becomes `error` with `error_message` set
- `docker compose logs video-worker` shows the worker booting via `npm run start:worker:dev` and consuming jobs
- The `AppModule` (API) does not register the processor — a test fails if someone imports `VideoProcessingModule` into the API graph

---

### SI-03.7 — Streaming, Download, and Thumbnail Endpoints

**Description:** Implement the public delivery endpoints: HTTP-range streaming (206/200/416) proxied from storage, the presigned-redirect download, and the thumbnail proxy. All are identified by the public `url_id`, anonymous-accessible, and serve only `ready` videos.

**Technical actions:**

- Create `src/videos/range.util.ts` — `parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable'` — parses `bytes=start-end`, `bytes=start-`, and `bytes=-suffix` forms per RFC 9110 single-range semantics; returns `'unsatisfiable'` for malformed or out-of-bounds ranges (start >= size, empty suffix)
- Create domain exception `InvalidRangeException` (`INVALID_RANGE`, 416) in `domain.exception.ts`
- Extend `VideosService`:
  - `getStreamableVideo(urlId: string): Promise<Video>` — finds by `url_id` requiring `status = 'ready'` (missing or not-ready → `VideoNotFoundException`; public routes never reveal draft/processing/error videos)
  - `getVideoStream(urlId, rangeHeader): Promise<StreamInfo>` — head the object, parse the range, `getObject` with `Range: bytes=start-end`, returning `{ stream, statusCode, contentLength, contentType, contentRange? }` (200 when no range header, 206 with exact `Content-Range` otherwise, 416 raised as `InvalidRangeException` for unsatisfiable ranges)
  - `getDownloadUrl(urlId): Promise<string>` — presigned GET on the public client with `ResponseContentDisposition: attachment; filename="<sanitized original file_name>"`, 1h expiry (TD-04)
  - `getThumbnailStream(urlId): Promise<{ stream: Readable; contentType: string }>` — requires `ready` **and** a non-null `thumbnail_key`
- Add controller routes (all `@Public()`, `@SkipThrottle()` on the three media routes is unnecessary — the controller-level `@Throttle` override from SI-03.4 already sets 60/min for the whole controller):
  - `@Public() @Get(':urlId/stream')` — uses `@Res({ passthrough: true })`: sets `Accept-Ranges`, `Content-Type`, `Content-Length`, `Content-Range` (when 206), then returns a `StreamableFile` wrapping the S3 read stream
  - `@Public() @Get(':urlId/download')` — `@HttpCode(HttpStatus.FOUND)`, redirects (302) to the presigned URL via `res.redirect()`
  - `@Public() @Get(':urlId/thumbnail')` — streams the JPEG via `StreamableFile` with `Content-Type: image/jpeg`
- Route-order caveat: register the `:urlId/*` routes so they don't collide with `:id` (the owner `GET /videos/:id` and the public `:urlId`-keyed routes coexist; Nest matches in declaration order — public media routes are declared with distinct sub-paths, so no ambiguity)
- Swagger decorators on the new routes with `@ApiResponse` for 200/206/302/404/416

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/range.util.spec.ts` | Unit | Parses `bytes=0-99`, `bytes=0-`, `bytes=-100` (suffix); open-ended end clamps to `size-1`; `start >= size` → unsatisfiable; malformed headers (`bytes=abc`, `bytes=5-1`) → unsatisfiable |
| `src/videos/videos.controller.spec.ts` | Unit | Controller delegates to the service with the parsed range for stream, returns the redirect URL for download, and the thumbnail stream info — plus `@Public()` metadata is present on the three media routes |
| `src/videos/videos.service.spec.ts` | Unit | (extended) `getVideoStream`: no range → 200 + full length; valid range → 206 + exact content range/length; unsatisfiable → `InvalidRangeException`; not-ready video → `VideoNotFoundException`; `getDownloadUrl` requests an attachment disposition with the original filename |
| `test/videos.e2e-spec.ts` | E2E | (extended) Against a ready video (uploaded + processed in the suite): `GET /videos/:urlId/stream` with `Range: bytes=0-99` → 206 with `Content-Range: bytes 0-99/<size>`, `Content-Length: 100`, and a 100-byte body; without Range → 200 + full body; `Range: bytes=999999999-` beyond size → 416; `GET /videos/:urlId/download` → 302 with a `Location` containing `X-Amz-Signature`; fetching the Location (test env points `S3_PUBLIC_ENDPOINT` at the internal endpoint) returns the full object with an attachment disposition; `GET /videos/:urlId/thumbnail` → 200 `image/jpeg` with non-empty body; draft/processing videos → 404 on all three public routes; anonymous requests succeed without a token |

**Dependencies:** SI-03.6 (the e2e suite requires the real worker path to produce a `ready` video)

**Acceptance criteria:**

- A `ready` video streams with correct 206 semantics: exact `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, and precisely the requested byte slice — seeking works without downloading the whole file
- Requests without a `Range` header receive the complete stream (200) with the right `Content-Length` and `Content-Type`
- Unsatisfiable ranges return 416 with `Content-Range: bytes */<size>`
- The download endpoint redirects to a signed storage URL that serves the file as an attachment; the API never proxies the full 10GB body
- The thumbnail endpoint serves the generated JPEG for `ready` videos
- Draft, processing, and error videos return 404 on all public routes (not publicly observable); anonymous access works on all three routes

---

### SI-03.8 — End-to-End Pipeline Verification and Definition of Done

**Description:** Verify the complete pipeline in one E2E flow (upload → process → ready → stream/download/thumbnail) against the real Compose infrastructure, refresh the OpenAPI export, and run the full Definition of Done gates.

**Technical actions:**

- Add a full-pipeline describe block to `test/videos.e2e-spec.ts` — the suite boots the `AppModule` (API) plus an in-process BullMQ `Worker` (Redis connection from the queue config) running the real `VideoProcessingService`: registers a user via the auth flow → `POST /videos` (draft) → `POST /videos/:id/upload/parts` → PUTs the parts of a synthetically generated MP4 directly to MinIO via the presigned URLs → collects ETags → `POST /videos/:id/upload/complete` (202, `processing`) → waits for the in-process worker to finish the job (polls `GET /videos/:id` until `ready`, bounded timeout) → asserts `duration_seconds` and `metadata` → streams a range → downloads via the redirect → fetches the thumbnail
- Regenerate `openapi.json` via `npm run openapi:export` (new `/videos` endpoints documented)
- Extend `src/openapi-export.integration-spec.ts` coverage to the `/videos` endpoints (every operation has a summary; protected routes declare the `access-token` security scheme; error responses reference `ApiErrorEnvelope`)
- Run the full Definition of Done: `docker compose exec nestjs-api npm test -- --runInBand`, `docker compose exec nestjs-api npm run test:e2e`, `docker compose exec nestjs-api npx tsc --noEmit`, `docker compose exec nestjs-api npm run lint`, `docker compose exec nestjs-api npm run build`
- Update `nestjs-project/CLAUDE.md` (and the root `CLAUDE.md` + `AGENTS.md` port) with the videos module, new services, worker, and commands — documentation-only change reflecting shipped code

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | The full-pipeline block (upload → process → ready → stream → download → thumbnail) passes against real Redis, MinIO, PostgreSQL, and ffmpeg |
| `src/openapi-export.integration-spec.ts` | Integration | (extended) All `/videos` operations are documented with summaries and appropriate security |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- The full-pipeline E2E passes: a video uploaded through the public protocol reaches `ready` with real metadata and a real thumbnail, then streams (206), downloads (302 → attachment), and serves its thumbnail — all via HTTP against the real infrastructure
- The complete unit + integration suite passes with `--runInBand`; the complete E2E suite passes
- `npx tsc --noEmit` exits with code 0; `npm run lint` passes; `npm run build` succeeds
- `openapi.json` contains the seven new `/videos` operations
- `progress.md` records every SI with its test results; `CLAUDE.md`/`AGENTS.md` describe the shipped behavior accurately

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | internal identifier (owner-facing routes) |
| url_id | varchar(11) | unique, not null | nanoid 11-char alphanumeric — the public identifier (TD-08) |
| channel_id | uuid | FK → channels.id, not null | owning channel (Fase 02 relation) |
| title | varchar(100) | not null | provided at upload initiation; editable in Fase 04 |
| status | video_status (enum) | not null, default `'draft'` | `draft` → `processing` → `ready` \| `error` (TD-10) |
| file_name | varchar(255) | not null | original client filename — display only, never used in storage keys |
| file_size | bigint | not null | bytes; validated ≤ 10 GiB at the API; number transformer for pg bigint→string |
| content_type | varchar(100) | not null | whitelisted video content types |
| storage_key | varchar(500) | not null | `videos/{id}/original.{ext}` (TD-09) |
| thumbnail_key | varchar(500) | nullable | `videos/{id}/thumbnail.jpg`; set by the worker |
| upload_id | varchar(200) | nullable | S3 multipart session id; cleared on completion |
| duration_seconds | real | nullable | ffprobe `format.duration` |
| metadata | jsonb | nullable | distilled probe metadata (format/bit_rate/video/audio) |
| error_message | varchar(500) | nullable | set when status = `error` |
| created_at | timestamp | not null, auto-generated | |
| updated_at | timestamp | not null, auto-generated | |

**Relations:** Video → Channel (many-to-one, owning side via `channel_id`)
**Indexes:** `(url_id)` — unique; `(channel_id)` — for per-channel queries (Fase 04)
**Status transitions:** `draft` (POST /videos) → `processing` (complete: storage finalized + job enqueued) → `ready` (worker success) | `error` (job exhausted attempts). Transient failures keep `processing` while BullMQ retries.

#### video_status enum (PostgreSQL type)

`'draft' | 'processing' | 'ready' | 'error'` — created by the `CreateVideos` migration, used by the entity `@Column({ enum: ... })`.

#### VideoMetadata (jsonb shape)

```json
{
  "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
  "bit_rate": 4523156,
  "video": { "codec_name": "h264", "width": 1920, "height": 1080, "r_frame_rate": "30/1" },
  "audio": { "codec_name": "aac", "sample_rate": 44100, "channels": 2 }
}
```

---

### API Contracts

#### POST /videos (SI-03.4)

**Request headers:** Authorization: Bearer `<access_token>`; Content-Type: application/json

**Request body:**
- title: string, required — 1–100 characters
- file_name: string, required — 1–255 characters (display only)
- file_size: integer, required — ≥ 1, ≤ 10737418240 (10 GiB)
- content_type: string, required — one of `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`

**Response 201:**
- id, url_id: string
- title, status (`'draft'`), file_name, content_type: string
- file_size: number
- upload_id: string — the S3 multipart session id
- part_size: number — 16777216 (16 MiB)
- parts_count: number — `ceil(file_size / part_size)`
- created_at, updated_at: string (ISO)

**Error responses:** 401 (no/invalid token); 400 VALIDATION_ERROR; 413 FILE_TOO_LARGE; 415 UNSUPPORTED_MEDIA_TYPE

---

#### POST /videos/:id/upload/parts (SI-03.5)

**Request headers:** Authorization: Bearer `<access_token>`; Content-Type: application/json

**Request body:**
- part_numbers: number[] — 1–128 items, each an integer in 1–10000 and ≤ the video's `parts_count`

**Response 200:**
- upload_id: string
- part_size: number
- urls: array of `{ part_number: number, url: string }` — presigned `PUT` URLs (1h expiry) for direct part upload to storage

**Error responses:** 401; 400 VALIDATION_ERROR; 404 VIDEO_NOT_FOUND (unknown id or not the owner); 409 INVALID_VIDEO_STATE (video not in `draft` or no active upload session)

---

#### POST /videos/:id/upload/complete (SI-03.5)

**Request headers:** Authorization: Bearer `<access_token>`; Content-Type: application/json

**Request body:**
- parts: array of `{ part_number: integer (1–10000), etag: string }` — at least 1 item; the ETags returned by the part PUTs

**Response 202:**
- id, url_id: string
- status: `'processing'`

**Error responses:** 401; 400 VALIDATION_ERROR; 404 VIDEO_NOT_FOUND; 409 INVALID_VIDEO_STATE (not `draft`); 409 UPLOAD_COMPLETION_FAILED (storage rejected the completion — invalid/missing ETags, expired upload session); 503 QUEUE_UNAVAILABLE (job could not be enqueued — row reverted to `draft`, client may retry)

---

#### GET /videos/:id (SI-03.4)

**Request headers:** Authorization: Bearer `<access_token>`

**Response 200:**
- id, url_id, title, status, file_name, content_type: string
- file_size: number
- duration_seconds: number | null
- metadata: VideoMetadata | null
- error_message: string | null
- created_at, updated_at: string (ISO)

**Error responses:** 401; 404 VIDEO_NOT_FOUND (unknown id or not the owner)

---

#### GET /videos/:urlId/stream (SI-03.7)

**Public** (anonymous). **Request headers:** optional `Range: bytes=<start>-<end>` (single range; `bytes=<start>-` and `bytes=-<suffix>` forms supported)

**Response 200** (no Range header): full body; headers `Content-Type: <video content type>`, `Content-Length: <file size>`, `Accept-Ranges: bytes`

**Response 206** (valid Range): the requested byte slice; headers `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end-start+1>`, `Accept-Ranges: bytes`, `Content-Type`

**Response 416 INVALID_RANGE:** `Content-Range: bytes */<size>` — malformed or unsatisfiable range

**Error responses:** 404 VIDEO_NOT_FOUND (unknown `url_id`, or video not `ready`)

---

#### GET /videos/:urlId/download (SI-03.7)

**Public** (anonymous).

**Response 302:** `Location: <presigned GET URL on the public storage endpoint>` — signed for 1 hour, `Content-Disposition: attachment; filename="<file_name>"` baked into the signature

**Error responses:** 404 VIDEO_NOT_FOUND

---

#### GET /videos/:urlId/thumbnail (SI-03.7)

**Public** (anonymous).

**Response 200:** the JPEG thumbnail body; headers `Content-Type: image/jpeg`, `Content-Length`

**Error responses:** 404 VIDEO_NOT_FOUND (unknown `url_id`, video not `ready`, or thumbnail not yet generated)

#### Validation Rules — Upload Initiation

| Field | Rule | Error message |
|-------|------|---------------|
| title | 1–100 characters | title must be longer than or equal to 1 / shorter than or equal to 100 characters |
| file_name | 1–255 characters | file_name must be longer than or equal to 1 / shorter than or equal to 255 characters |
| file_size | positive integer ≤ 10 GiB | file_size must be an int / ≥ 1 (schema); > 10 GiB → FILE_TOO_LARGE (domain) |
| content_type | one of the whitelist | content_size must be one of the allowed values (schema); non-video type → UNSUPPORTED_MEDIA_TYPE (domain) |
| part_numbers | 1–128 integers in 1–10000 | each value must be an int ≥ 1 and ≤ 10000 |
| parts | ≥ 1 { part_number, etag } | each part must include a valid part_number and non-empty etag |

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Notes |
|----------|--------|---------------|-------|
| POST /videos | | ✓ | any confirmed user; video owned by the user's channel |
| POST /videos/:id/upload/parts | | ✓ owner only | non-owner → 404 (ownership not revealed) |
| POST /videos/:id/upload/complete | | ✓ owner only | non-owner → 404 |
| GET /videos/:id | | ✓ owner only | status polling for the upload/processing flow |
| GET /videos/:urlId/stream | ✓ | | only `ready` videos; anonymous per product requirement |
| GET /videos/:urlId/download | ✓ | | only `ready` videos |
| GET /videos/:urlId/thumbnail | ✓ | | only `ready` videos with a generated thumbnail |

All routes are protected by the global `JwtAuthGuard` unless decorated `@Public()`. The `VideosController` overrides the global throttler with `@Throttle({ default: { limit: 60, ttl: 60000 } })` — range-driven playback issues several requests per session, which the inherited 10/min auth default would throttle.

---

### Error Catalog

**Error response format:** (inherited from phase-02-auth/TD-07)
```
{ statusCode: number, error: string, message: string }
```

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| FILE_TOO_LARGE | 413 | File exceeds the maximum allowed size (10GB) | POST /videos with `file_size` > 10 GiB |
| UNSUPPORTED_MEDIA_TYPE | 415 | Unsupported video content type | POST /videos with a `content_type` outside the whitelist |
| VIDEO_NOT_FOUND | 404 | Video not found | owner routes: unknown id or not the owner; public routes: unknown `url_id` or video not `ready` |
| INVALID_VIDEO_STATE | 409 | Video is not in the required state for this operation | parts signing or completion on a video that is not `draft` (or has no active upload session) |
| UPLOAD_COMPLETION_FAILED | 409 | Upload completion failed in storage | CompleteMultipartUpload rejected (NoSuchUpload, InvalidPart) |
| QUEUE_UNAVAILABLE | 503 | Processing queue is unavailable, try again later | job enqueue failed at completion (row reverted to `draft`) |
| INVALID_RANGE | 416 | Requested range not satisfiable | stream request with a malformed or unsatisfiable Range header |
| VALIDATION_ERROR | 400 | (array of field errors) | inherited — request body/query fails DTO validation |

---

### Events/Messages

#### Queue: `video-processing` (BullMQ on Redis)

| Aspect | Value |
|--------|-------|
| Transport | BullMQ (`@nestjs/bullmq`) over Redis (`redis` Compose service, `maxmemory-policy: noeviction`) |
| Job name | `process` |
| Job payload | `{ videoId: string }` — minimal; the worker re-hydrates all state from PostgreSQL (DB is the source of truth, TD-10) |
| Job options | `attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }` (5s, 10s), `removeOnComplete: true`, `removeOnFail: false` |
| Producer | API — `VideosService.completeUpload`, after the storage completion succeeds and the row is `processing` |
| Consumer | worker container — `VideoProcessor` (`@Processor('video-processing')`, concurrency 1), registered only in the worker module graph (TD-05) |

#### Lifecycle contract

```
POST /videos                → row: draft (upload_id set)
  (client PUTs parts to presigned URLs — no API involvement)
POST /videos/:id/complete   → storage: object finalized → row: processing (upload_id cleared) → queue: add 'process' {videoId}
worker picks job            → ffprobe/ffmpeg over internal presigned URL → thumbnail uploaded → row: ready (duration, metadata, thumbnail_key)
worker attempt fails        → row stays processing; BullMQ schedules retry (5s, 10s)
attempts exhausted          → row: error (error_message set)
```

#### Semantics

- **Delivery:** at-least-once — the processor is idempotent: processing a `ready` video regenerates metadata/thumbnail and returns to `ready`; processing a `draft`/`processing` video proceeds normally (tolerant of enqueue-before-update orderings).
- **Failure classification:** any thrown error from probe/extract/upload fails the attempt; the catch path (or the worker `failed` event, using the installed `@nestjs/bullmq` API) marks `error` only when no attempts remain.
- **Stalled jobs** (worker crash mid-processing) are re-delivered by BullMQ's stalled detection and follow the same retry budget.
- **Enqueue failure** (Redis down at completion): the API compensates by reverting the row to `draft` and returning 503 `QUEUE_UNAVAILABLE` — no `processing` row without a job.
- **Transactional-outbox** (job insertion committed atomically with the status update) is deliberately out of scope for Phase 03 — noted as a production hardening item.

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
└── SI-03.3
        (SI-03.2 and SI-03.3 are parallelizable)

SI-03.2 + SI-03.3
└── SI-03.4
    └── SI-03.5
        └── SI-03.6
            └── SI-03.7
                └── SI-03.8
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3 → SI-03.4 → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8

## Deliverables

- [ ] 10GB-capable upload where the API never receives file bytes (presigned multipart, 16MiB parts, batch part signing)
- [ ] Draft pre-registration at upload initiation (`POST /videos` creates the `draft` row + multipart session)
- [ ] Upload completion finalizes storage, flips to `processing`, and enqueues the processing job
- [ ] Processing queue (BullMQ on Redis) with a dedicated worker container consuming jobs
- [ ] Automatic processing: ffprobe duration/metadata extraction + ffmpeg thumbnail generation (single frame at ~1s, 640px JPEG)
- [ ] Worker reads media over the internal presigned URL — no full-file download
- [ ] Failure policy: BullMQ retries with exponential backoff; final failure marks `error` with message
- [ ] Unique short `url_id` (nanoid, 11 chars) per video, unique-constraint backed
- [ ] Streaming with HTTP Range semantics (206/200/416) — no full download required for playback
- [ ] Download via presigned redirect with attachment disposition
- [ ] Thumbnail served publicly per `url_id`
- [ ] Object storage (MinIO) + queue (Redis) + worker running via `docker compose up -d`
- [ ] `videos` table migration (enum status, FK to channels, unique url_id) with apply/revert verified
- [ ] Error catalog extended with the seven new domain codes
- [ ] OpenAPI documentation updated for all seven `/videos` endpoints
- [ ] All SI tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E suite passes including the full upload → process → stream pipeline (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] `npx tsc --noEmit` exits with code 0; `npm run lint` passes; `npm run build` succeeds
- [ ] `CLAUDE.md` / `AGENTS.md` updated to reflect the shipped videos module, endpoints, queue/worker, and storage
