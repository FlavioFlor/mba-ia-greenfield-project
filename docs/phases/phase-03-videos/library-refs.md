---
libs:
  bullmq:
    version: "^6.7.10"
    docs: "https://docs.bullmq.io"
    fetched_at: "2026-12-01T10:30:00-03:00"
  "@nestjs/bullmq":
    version: "^11.0.5"
    docs: "https://docs.nestjs.com/techniques/queues"
    fetched_at: "2026-12-01T10:30:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1182.0"
    docs: "https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/javascript_s3_code_examples.html"
    fetched_at: "2026-12-01T10:30:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1182.0"
    docs: "https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/"
    fetched_at: "2026-12-01T10:30:00-03:00"
  nanoid:
    version: "^3.3.8"
    docs: "https://github.com/ai/nanoid"
    fetched_at: "2026-12-01T10:30:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-01T10:11:22-03:00"
---

# phase-03-videos — Library References

Distilled docs for libraries decided in this phase. Versions confirmed against the npm registry (latest compatible with the installed stack: NestJS 11, TypeScript 5.7, CJS compilation). The Context7 MCP server is not available in this toolchain (OpenCode harness — see the note at the bottom); the official documentation sources were consulted via the web instead and are cited per library. Re-fetch when the underlying TD changes.

## bullmq

**Source:** https://docs.bullmq.io (BullMQ official docs — Queues, Workers, Going to production) — maps to `phase-03-videos/TD-01` Decision A.

### Queue (producer side — used by the API)

```typescript
import { Queue } from 'bullmq';

const queue = new Queue('video-processing', {
  connection: { host: 'redis', port: 6379 },
});

const job = await queue.add('process', { videoId }, {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 }, // 2^(n-1) * delay
  removeOnComplete: true,
  removeOnFail: false,
});
```

- `queue.add(name, data, opts)` returns a `Job` with `id`. Data must be JSON-serializable — the payload carries only `{ videoId }`; the worker re-hydrates state from PostgreSQL (DB is the source of truth, TD-10).
- Jobs are persisted in Redis and survive worker restarts; workers pull jobs when they connect.
- Job options per the official docs: `attempts` (total attempts, default 1), `backoff` (`fixed` | `exponential` with `delay`), `removeOnComplete`/`removeOnFail` retention.

### Worker (consumer side — used by the video worker)

```typescript
import { Worker } from 'bullmq';

const worker = new Worker('video-processing', async (job) => {
  // processor: async (job) => result; throw to fail the attempt
}, { connection: { host: 'redis', port: 6379 }, concurrency: 1 });

worker.on('failed', (job, err) => {
  if (job && job.attemptsMade >= job.opts.attempts) {
    // final failure — no more retries will be scheduled
  }
});
await worker.close(); // graceful shutdown
```

- Processor can return a promise; an unhandled rejection/throw marks the attempt as failed and schedules the next retry (when attempts remain).
- `concurrency: 1` for CPU-bound ffmpeg work (one video at a time per worker).
- On the `failed` event, `job.attemptsMade` counts the failed attempts so far; when it reaches `job.opts.attempts` the job will not be retried — this is the hook that flips the video status to `error` (TD-10).

### Production requirements (from "Going to production")

- Redis must run with `maxmemory-policy noeviction` (BullMQ breaks if keys are evicted) — set in the Compose service command.
- AOF persistence recommended for job durability.
- Producers should fail fast on connection loss; workers should reconnect and wait.

### ioredis note

BullMQ depends on ioredis internally; `connection: { host, port }` accepts plain ioredis options — no separate `ioredis` install is needed for this phase.

---

## @nestjs/bullmq

**Source:** https://docs.nestjs.com/techniques/queues (official NestJS Queues recipe) — maps to `phase-03-videos/TD-01` Decision A (NestJS integration layer).

### Registration and injection

```typescript
BullModule.forRootAsync({
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: { host: cfg.host, port: cfg.port },
  }),
}),
BullModule.registerQueue({ name: 'video-processing' }),
```

- `registerQueue()` instantiates/registers the queue by `name`; queues are shared across processes connected to the same Redis.
- Inject with `@InjectQueue('video-processing') private readonly videoQueue: Queue` — the queue name is the injection token.

### Processors (worker side only)

```typescript
@Processor('video-processing')
export class VideoProcessor {
  @Process()
  async process(job: Job<{ videoId: string }>): Promise<void> { ... }
}
```

- `@Processor(queueName)` registers a BullMQ worker when the containing module is instantiated. **Key architectural constraint for TD-05:** the module that declares the processor must only be imported by the worker application module — importing it into `AppModule` would start processing jobs inside the API.
- `@nestjs/bullmq` v11.0.5 peers: `@nestjs/common`/`@nestjs/core` `^10 || ^11`, `bullmq ^3 || ^4 || ^5 || ^6` — compatible with the project's NestJS 11. **Pinned to v11 deliberately:** v12+ is ESM-only (`"type": "module"`) and Jest 30's CJS runtime cannot `require` it — v11.0.5 is the newest CommonJS release with the same `BullModule`/`@Processor`/`@OnWorkerEvent` API surface.

---

## @aws-sdk/client-s3

**Source:** AWS SDK for JavaScript v3 developer guide + API reference (S3 code examples) — maps to `phase-03-videos/TD-02` and `TD-12` Decision A.

### Client construction (S3-compatible endpoint)

```typescript
import { S3Client } from '@aws-sdk/client-s3';

const client = new S3Client({
  region: 'us-east-1',
  endpoint: 'http://minio:9000',            // internal Docker endpoint
  credentials: { accessKeyId: 'streamtube', secretAccessKey: 'streamtube' },
  forcePathStyle: true,                      // required for MinIO path-style addressing
});
```

- `forcePathStyle: true` makes the client use `http://minio:9000/<bucket>/<key>` instead of virtual-host style — MinIO in Docker requires it.
- SigV4 is the default signing; the same client works against real S3 by omitting `endpoint`/`forcePathStyle`.

### Multipart upload orchestration (TD-02)

```typescript
import {
  CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';

// 1. initiate — API side, at upload start (video becomes draft)
const { UploadId } = await client.send(new CreateMultipartUploadCommand({
  Bucket, Key, ContentType,
}));

// 2. upload one part — used by tests and by the worker; browsers use presigned URLs
const { ETag } = await client.send(new UploadPartCommand({
  Bucket, Key, UploadId, PartNumber, Body,
}));

// 3. finalize — API side, at complete (parts sorted by PartNumber ascending)
await client.send(new CompleteMultipartUploadCommand({
  Bucket, Key, UploadId,
  MultipartUpload: { Parts: [{ PartNumber, ETag }, /* ... */] },
}));
```

- S3 constraints: 1–10,000 parts; each part ≥ 5MiB except the last; part size 16MiB fixed by TD-02 (640 parts for 10GB).
- `CompleteMultipartUploadCommand` fails with `NoSuchUpload` (expired/aborted upload id) or `InvalidPart` (wrong/missing ETag) — mapped to the `UPLOAD_COMPLETION_FAILED` domain error.
- Incomplete multipart uploads hold storage until aborted — cleanup of abandoned uploads is out of Phase 03 scope (noted in the plan).

### Object read (streaming proxy, TD-03)

```typescript
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

const head = await client.send(new HeadObjectCommand({ Bucket, Key }));
// head.ContentLength (number), head.ContentType

const res = await client.send(new GetObjectCommand({ Bucket, Key, Range: 'bytes=0-999' }));
// res.Body is a Readable stream; res.ContentLength is the slice length
```

- `Range: 'bytes=start-end'` on GET is honored by S3/MinIO (single range only) — the streaming endpoint pipes `res.Body` to the HTTP response with 206.
- With no `Range`, the full object streams back (200 case).

### Object write (thumbnail upload, worker side)

```typescript
import { PutObjectCommand } from '@aws-sdk/client-s3';
await client.send(new PutObjectCommand({
  Bucket, Key: 'videos/<id>/thumbnail.jpg',
  Body: fileBufferOrStream, ContentType: 'image/jpeg',
}));
```

### Bucket bootstrap (TD-09)

```typescript
import { CreateBucketCommand, PutBucketCorsCommand, GetBucketCorsCommand } from '@aws-sdk/client-s3';

await client.send(new CreateBucketCommand({ Bucket })); // throws BucketAlreadyOwnedByYou if exists
await client.send(new PutBucketCorsCommand({
  Bucket,
  CORSConfiguration: {
    CORSRules: [{
      AllowedOrigins: ['*'],             // dev; tighten per environment
      AllowedMethods: ['GET', 'PUT'],
      AllowedHeaders: ['*'],
      ExposeHeaders: ['ETag'],           // browser needs the ETag to complete the multipart flow
      MaxAgeSeconds: 3600,
    }],
  },
}));
```

- `CreateBucket` failing with name `BucketAlreadyOwnedByYou` is the idempotency signal — catch by `error.name`.
- CORS `ExposeHeaders: ['ETag']` is mandatory for browser-direct part uploads (the client reads the ETag from the PUT response to send back at complete).

---

## @aws-sdk/s3-request-presigner

**Source:** AWS SDK v3 `@aws-sdk/s3-request-presigner` API reference — maps to `phase-03-videos/TD-02` (part URLs) and `TD-04` (download redirect).

### Presigning part uploads (browser → MinIO)

```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { UploadPartCommand } from '@aws-sdk/client-s3';

const url = await getSignedUrl(client, new UploadPartCommand({
  Bucket, Key, UploadId, PartNumber,   // no Body on the presigned command
}), { expiresIn: 3600 });
```

- The signed URL allows a single `PUT` of exactly that part. The command must NOT carry `Body` — the browser supplies the bytes.
- Each part number needs its own presigned URL; signing in batches (e.g., 64 part numbers per request) keeps payloads small and supports resumable sessions (TD-02).

### Presigning downloads (TD-04)

```typescript
import { GetObjectCommand } from '@aws-sdk/client-s3';

const url = await getSignedUrl(publicClient, new GetObjectCommand({
  Bucket, Key,
  ResponseContentDisposition: `attachment; filename="${fileName}"`,
}), { expiresIn: 3600 });
```

- `ResponseContentDisposition` is a query-param override baked into the signature — MinIO/S3 respond with `Content-Disposition: attachment` when the URL is fetched, forcing a file download.

### Critical: host binding of signatures

SigV4 signs the `Host` header — a URL signed for `http://minio:9000` does not work when fetched via `http://localhost:9000`. Therefore two clients are provisioned (TD-04): one with the internal endpoint (`S3_ENDPOINT`, used by the API/worker for all object operations and internal presigning) and one with the public endpoint (`S3_PUBLIC_ENDPOINT`, default `http://localhost:9000`, used only to presign URLs handed to clients outside Docker).

---

## nanoid

**Source:** https://github.com/ai/nanoid (official repository README) — maps to `phase-03-videos/TD-08` Decision A.

### customAlphabet for URL identifiers

```typescript
import { customAlphabet } from 'nanoid';

const generateUrlId = customAlphabet(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  11,
);
const urlId: string = generateUrlId();
```

- 11 alphanumeric chars ≈ 65.5 bits of entropy — collision probability is negligible at any realistic scale, and the `UNIQUE` column constraint plus regenerate-on-collision retry makes it airtight.
- **v3 is deliberately pinned (3.3.8 — the last CommonJS release).** nanoid ≥ 5 is ESM-only; this project compiles to CommonJS (`module: nodenext` with CJS package context), and ESM-only imports break `ts-jest` and the CJS runtime. The v3 API surface used here (`customAlphabet`) is identical to v5's.

---

## ffmpeg / ffprobe (container binaries — not an npm dependency)

**Source:** FFmpeg official documentation (ffmpeg.org) and ffprobe docs — maps to `phase-03-videos/TD-06`, `TD-07`, `TD-11` Decision A.

Binaries come from the container image (`apt-get install -y ffmpeg` on the Debian slim base — the same base as the API image, TD-05). Invoked via `child_process.spawn` with argument arrays (no shell string — no injection surface).

### Metadata extraction (TD-06/TD-07)

```text
ffprobe -v error -print_format json -show_format -show_streams <input-url-or-file>
```

- stdout is JSON: `{ streams: [{ codec_name, codec_type, width, height, r_frame_rate, ... }], format: { duration: "154.560000", format_name, bit_rate, size, ... } }`.
- `-v error` suppresses the banner; duration lives in `format.duration` as a decimal string.
- `<input>` can be the presigned GET URL — the HTTP demuxer issues ranged reads and seeks on its own (TD-07).

### Thumbnail extraction (TD-11)

```text
ffmpeg -y -ss 1 -i <input-url> -frames:v 1 -vf scale=640:-2 -q:v 2 <output.jpg>
```

- `-ss` before `-i` = input seeking (demuxer-level, fast, only reads what is needed).
- `-frames:v 1` encodes exactly one frame; `scale=640:-2` caps width at 640 keeping aspect with even height; `-q:v 2` is high-quality JPEG.

### Test fixture generation (used by integration/e2e specs)

```text
ffmpeg -y -f lavfi -i testsrc=duration=2:size=320x240:rate=15 \
  -f lavfi -i sine=frequency=440:duration=2 \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart test-video.mp4
```

- Generates a small real H.264/AAC MP4 without any fixture file in the repo; `+faststart` places the moov atom at the front (progressive-friendly).
- Spawned with a timeout and kill (SIGTERM → SIGKILL) in the worker's process runner to avoid hung jobs.

---

_Tooling note: the research and resolve stages for this phase were executed in the OpenCode harness, where the Context7 MCP server configured for Claude Code in `.mcp.json` is not available. The equivalent official documentation for each library (cited as `docs:` in the frontmatter) was consulted via the web during research; versions were confirmed against the npm registry and will be locked by `package-lock.json` at installation (SI-03.1)._
