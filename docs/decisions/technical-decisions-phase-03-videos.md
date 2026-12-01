---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-01
scope_description: "Backend for video upload and processing: message queue, 10GB upload strategy, object storage usage (bucket/key layout, presigned URLs), FFmpeg worker, unique URL identifier, streaming/download delivery, and video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the videos module (upload orchestration, processing queue, streaming/download endpoints), the object-storage integration, the video worker, the new Docker Compose services (Redis, MinIO, worker), and the videos table migration.
- `next-frontend/` — Frontend out of scope for this phase: no screens are planned (the upload UI belongs to a future phase). No open decision in this document.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The project plan leaves the queue explicitly open ("Message Queue — TBD" in the architecture diagram; "Serviço de processamento em segundo plano (filas)" is a Phase 03 capability). The queue decouples the API from the heavy FFmpeg processing: the API publishes a job when an upload completes, and a worker consumes it. This is the main open stack decision of the phase.

**Options:**

### Option A: BullMQ on Redis
- Redis-backed job system; jobs are persisted in Redis lists/hashes. Workers pull jobs with concurrency control, automatic retries with backoff, stalled-job detection, and event listeners (`completed`, `failed`). NestJS integrates it via `@nestjs/bullmq` (`BullModule.forRoot`, `registerQueue`, `@Processor`).
- **Pros:** First-class NestJS integration through `@nestjs/bullmq` (producers as injectable queues, processors as injectable classes). Purpose-built for job queues: per-job `attempts`/`backoff`, delayed jobs, priorities, concurrency limits — all needed for video processing. Jobs survive worker restarts (Redis persistence). Huge adoption; official production guidance (AOF persistence, `maxmemory-policy: noeviction`). Redis is a single lightweight container in dev and a managed service in prod.
- **Cons:** Adds Redis to the infrastructure (one more service to run/monitor). BullMQ requires `noeviction` memory policy — Redis shared as a cache would misbehave. Redis persistence (AOF) must be configured deliberately or jobs can be lost on restart. At-least-once delivery requires idempotent processors.

### Option B: RabbitMQ (AMQP broker)
- Full message broker with exchanges, routing, queues, and acknowledgments. Producers publish to an exchange; the worker consumes from a queue via a client library (e.g., `amqplib`) — no mature NestJS integration package.
- **Pros:** Battle-tested broker with strong delivery guarantees and dead-lettering out of the box. Messages are small — a 10GB video never crosses the broker (only job identifiers do). Scales to complex routing topologies.
- **Cons:** Heavier operational footprint ( Erlang-based container, more memory) for a workload that is a simple single-queue job pipeline. No official NestJS module — manual client wiring, manual retry/backoff logic, manual consumer lifecycle. Work/queue topology (exchanges, bindings, DLQs) is overkill for "process this video id". More concepts to teach/learn for the course context.

### Option C: pg-boss (PostgreSQL-backed queue)
- Job queue that stores jobs in PostgreSQL tables; the API and worker share the existing database. No new infrastructure.
- **Pros:** Zero new infrastructure — PostgreSQL is already in the stack and backed up. Transactional job creation: inserting the job and updating the video row can commit atomically (solves the dual-write problem). Simple ops story for the course.
- **Cons:** Long-running jobs hold... polling-based consumption — workers poll the jobs table (interval-based), adding latency and DB load vs. Redis's push-based BRPOPLPUSH-style delivery. Retry/backoff policies are less rich than BullMQ's. The DB becomes the processing bottleneck: video processing metadata writes, user traffic, and queue polling compete for the same Postgres. Diverges from the NestJS ecosystem's documented queue recipe.

**Recommendation:** **Option A (BullMQ on Redis)** — the workload is exactly BullMQ's sweet spot (long-running CPU-bound jobs, retries with exponential backoff, concurrency control, stalled detection), with first-class `@nestjs/bullmq` integration that keeps producers and processors inside the NestJS DI system. Redis is a single small container in dev and a standard managed service in production; the ops requirements (`noeviction`, AOF) are documented by BullMQ's production guide. RabbitMQ's routing power and pg-boss's zero-infra appeal do not outweigh the integration and policy richness BullMQ gives this stack. Libraries: `bullmq@^6.7.x` + `@nestjs/bullmq@^11.0.5` — v11.0.5 is the newest CommonJS release (v12 is ESM-only and breaks the Jest 30 CJS test runtime) and still peers NestJS 11 + bullmq 6.

**Decision:** A (BullMQ on Redis)

---

## TD-02: Large-File Upload Strategy (up to 10GB)

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The project plan requires uploading files up to 10GB without hurting system performance, and warns that the upload "precisa ser feito de forma que não trave o sistema e permita retomar em caso de falha de conexão". Routing the file through the API (multipart/form-data buffering) would tie up API memory/CPU and bandwidth for the whole transfer. The architecture diagram already has the browser talking to Object Storage directly ("Frontend → Storage: Streams"). This decision covers the upload protocol and the S3 multipart session management.

**Options:**

### Option A: S3 multipart upload with presigned part URLs (browser → storage direct)
- The API orchestrates and never touches file bytes: (1) client asks the API to start an upload — the API pre-registers the video as a draft, calls `CreateMultipartUpload` and stores the `uploadId`; (2) the API presigns `UploadPart` URLs for batches of part numbers, the client PUTs each part (8–64MB slices) directly to MinIO and collects the returned `ETag`s; (3) the client sends the ETags back, the API calls `CompleteMultipartUpload` and enqueues processing. A failed part is simply re-PUT (or re-signed) — resume is native.
- **Pros:** The API never buffers a single byte of a 10GB file — zero memory/CPU pressure, no request-size limits. Parallel part uploads from the browser (fast on good connections). Per-part retry and resume after connection failures for free. Presigned URLs are short-lived and scoped to one object key + part number. The same code path works against real S3 in production.
- **Cons:** Three-step protocol (initiate → sign parts → complete) instead of a single POST — more API surface and more client logic. Requires CORS configuration on the bucket (PUT method, ETag expose header) for browser uploads. S3 constraints to respect: 1–10000 parts, ≥5MB per part (except the last), presigned URLs expire (session length limit for very slow connections). Server must store the `uploadId` and reconcile abandoned uploads.

### Option B: Single presigned PUT URL (browser → storage direct, no multipart)
- The API presigns one `PutObject` URL for the whole 10GB file; the client streams the file in a single PUT.
- **Pros:** Simpler protocol — one presigned URL, no `uploadId` bookkeeping, no complete step (object exists as soon as the PUT finishes).
- **Cons:** A single 10GB PUT has no resume: any connection failure restarts the entire transfer from byte zero. One HTTP request held open for hours is fragile (proxies, timeouts). No parallelism. Presigned URL expiry bounds the total upload time. Violates the project plan's "permita retomar em caso de falha de conexão" concern.

### Option C: Upload proxied through the API (multipart/form-data or chunked POST)
- The client sends the file to the API (e.g., `@nestjs/platform-express` with a streaming handler or `FileInterceptor` writing to storage while receiving).
- **Pros:** Single API surface; no bucket CORS setup; the API sees the whole stream (virus scanning, validation mid-flight).
- **Cons:** The API becomes the byte pipe for 10GB: memory pressure (unless carefully streamed), one busy connection per upload, and bandwidth doubled (client→API + API→storage). This is exactly the "travar o sistema" failure mode the plan warns against, and the architecture diagram places uploads directly on the storage path. Body-size limits and proxy timeouts must be raised to absurd values.

### Option D: tus resumable-upload protocol
- An open protocol for resumable uploads (create an upload resource, PATCH chunks at offsets, resume by asking the offset). Needs a tus server implementation (e.g., `tus-server`/custom Nest controller) backed by S3 multipart, plus a tus client (Uppy).
- **Pros:** Standardized resume semantics with a rich client ecosystem (Uppy handles pause/retry UI). Protocol-level offset tracking independent of storage.
- **Cons:** An entire protocol layer to implement/operate that ultimately wraps S3 multipart anyway (tus server buffers or maps chunks to parts). Extra moving part (a tus-capable service) for semantics we already get natively from presigned multipart. No official NestJS integration. Overkill when the browser can speak S3 multipart directly.

**Recommendation:** **Option A (S3 multipart + presigned part URLs)** — it is the only option that keeps 10GB of bytes out of the API (the plan's hard requirement), gives per-part resume/retry natively, parallelizes in the browser, and matches the architecture diagram's storage-direct flow. The three-step orchestration cost is small and testable; bucket CORS is a one-time setup. Part size fixed at 16MiB: 10GB ÷ 16MiB = 640 parts — comfortably under S3's 10,000-part limit, while keeping retry granularity and signing payload small.

**Decision:** A (S3 multipart + presigned part URLs, 16MiB part size, draft pre-registration at initiation)

---

## TD-03: Video Streaming Delivery

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo)

**Context:** Watching a video must not require downloading the whole file. Browsers/HTML5 players implement this with HTTP range requests: the `<video>` element issues `Range: bytes=start-end` and expects `206 Partial Content` with an exact `Content-Range` and `Content-Length`, plus `Accept-Ranges: bytes` (and 416 for unsatisfiable ranges). The file lives in MinIO (S3 API supports `Range` on GET). Delivery options differ in where the bytes flow and who authorizes.

**Options:**

### Option A: API proxy with Range support (206)
- `GET /videos/{urlId}/stream` on the API (public — anonymous watching is a product requirement). The service loads the video (must be `ready`), `HeadObject`s the size/content type, parses the `Range` header, issues `GetObject` with the corresponding S3 `Range`, and pipes the slice back with `206` + `Content-Range`/`Accept-Ranges`/`Content-Length` (200 for no-range, 416 for invalid ranges).
- **Pros:** Authorization and state checks centralized in the API (only `ready` videos are streamable; future visibility rules land here). No bucket CORS required for playback. The endpoint is directly testable end-to-end with supertest (`Range: bytes=0-99` → 206, exact headers, exact byte slice). Works for any client that speaks HTTP, not just browsers.
- **Cons:** Every streamed byte transits the API (bandwidth cost) — a real concern at scale, mitigated later by CDN/presigned-GET (out of Phase 03 scope). Adds a streaming code path to the API (parsing ranges, piping streams).

### Option B: Presigned GET URL redirect (302 to storage)
- The API authorizes the request and responds with a short-lived presigned `GetObject` URL on MinIO; the player fetches ranges directly from storage (S3 presigned GETs honor `Range`).
- **Pros:** Bytes never touch the API — offloads bandwidth entirely. S3/MinIO serves ranges natively and fast. Matches the architecture diagram's "Frontend → Storage: Streams".
- **Cons:** Each seek may need a fresh redirect (or a long-lived signed URL); URL expiry vs. long viewing sessions is a real trade-off. Bucket CORS must be configured for cross-origin playback. Harder to test end-to-end (the signed URL points at storage's host, which differs inside/outside Docker). Authorization state can drift between redirect and fetch (signed URL keeps working even if the video is later unpublished — acceptable short-term, but a policy hole).

**Recommendation:** **Option A (API proxy with Range support)** — Phase 03 needs a streaming contract that is verifiable, authorized, and state-aware; the proxy delivers all three with supertest-friendly behavior and no CORS setup. The bandwidth offload (presigned/CDN) is a production-scale concern registered as a future evolution, not a Phase 03 requirement.

**Decision:** A (API proxy with HTTP Range / 206 Partial Content)

---

## TD-04: Video Download Delivery

**Scope:** Backend

**Capability:** Download do vídeo pelo usuário

**Context:** Users must be able to download the video file (up to 10GB). A download differs from streaming: the full file is expected, ideally as an attachment. Forcing 10GB through the API wastes bandwidth exactly like proxied uploads would; on the other hand the download must be discoverable through a stable API endpoint.

**Options:**

### Option A: Presigned GET redirect with attachment disposition
- `GET /videos/{urlId}/download` (public for `ready` videos): the API authorizes, then presigns a `GetObject` URL including `response-content-disposition: attachment; filename="..."` and redirects (302). The browser/download-manager fetches the bytes straight from MinIO.
- **Pros:** The API never proxies the 10GB body. `response-content-disposition` forces "save as" behavior natively in S3/MinIO. Presigned URLs support range/resume in download managers. One endpoint, one redirect — small API surface.
- **Cons:** The signed URL is valid for its expiry window and for anyone holding it (no per-request re-authorization after the redirect). Requires a public-facing storage endpoint for signing (the URL must be resolvable by the client — needs a dedicated `S3_PUBLIC_ENDPOINT` config distinct from the internal Docker endpoint). Bucket CORS not required for a plain browser navigation.

### Option B: API proxy stream with attachment headers
- Same as the streaming proxy but with `Content-Disposition: attachment` and full-file (range-optional) semantics.
- **Pros:** Fully controlled and testable; no public endpoint/URL-expiry concerns.
- **Cons:** 10GB through the API per download — the bandwidth/multiplier problem again. For a "download the whole thing" flow, proxying is the worst case of the API-as-pipe anti-pattern.

**Recommendation:** **Option A (presigned GET redirect)** — downloads are exactly the "give me the whole big file" case where the storage-direct path pays off, and the architecture diagram already models the browser talking to storage. The `S3_PUBLIC_ENDPOINT` (default `http://localhost:9000` in dev) handles the inside/outside Docker hostname split. Authorization stays at the API edge (only `ready` videos, stable endpoint), and the expiry window (configurable, default 1h) bounds the URL's lifetime.

**Decision:** A (Presigned GET redirect with attachment disposition, 1h expiry)

---

## TD-05: Video Worker Runtime

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram has a dedicated "Video Worker (FFmpeg)" container: it consumes jobs from the queue, reads/writes storage, and updates the database. The runtime shape determines how the worker is built, deployed, and kept separate from the API.

**Options:**

### Option A: Dedicated container running a minimal Nest application context
- A separate entrypoint (`src/worker/main.ts`) boots a `WorkerModule` via `NestFactory.createApplicationContext` — a full Nest DI container without an HTTP server. The module reuses the shared config (Joi validation, `registerAs` namespaces), TypeORM `forRootAsync`, `StorageModule`, and registers the BullMQ `@Processor` that only exists in the worker module graph (never imported by `AppModule`). Runs as its own Compose service.
- **Pros:** True process/container isolation — API traffic and FFmpeg CPU spikes never share an event loop; each scales independently (more worker replicas later). Reuses all project conventions (config validation, DI, repository pattern) — no parallel infrastructure code. `enableShutdownHooks` + BullMQ worker close give clean graceful shutdown. The processor code is importable by tests (integration/e2e exercise the same classes).
- **Cons:** Two processes to run/debug in dev (Compose mitigates it). Worker and API share the same codebase/image, so a careless module import could accidentally start processing in the API — mitigated by keeping the processor module out of `AppModule` and covering it with a test asserting the API app does not register the processor.

### Option B: BullMQ Worker instantiated directly (no Nest) in a plain Node script
- A standalone script creates the TypeORM `DataSource`, an `S3Client`, and a raw `new Worker(...)` from `bullmq` — no Nest DI at all.
- **Pros:** Minimal bootstrap; fewer moving parts; fastest cold start.
- **Cons:** Bypasses the project's conventions: no Joi env validation, no `forRootAsync` config sharing, hand-rolled DI (constructor wiring), duplicate data-source setup, no `@Processor` ecosystem. Two divergent styles in one codebase — the exact inconsistency the course workflow tries to avoid.

### Option C: Processor inside the API process (`@Processor` registered in `AppModule`)
- The API app itself hosts the processor; FFmpeg spawns inside API containers.
- **Pros:** Single deployment; zero orchestration.
- **Cons:** Directly contradicts the architecture diagram (dedicated Video Worker container). FFmpeg is CPU-heavy: transcodes/thumbnail extraction would compete with request handling in the same process (the "block the event loop" problem the queue was chosen to avoid). Cannot scale processing independently of traffic. A crashing FFmpeg takes down API requests.

**Recommendation:** **Option A (dedicated container + minimal Nest application context)** — matches the target architecture, keeps the processing graph physically separate from the HTTP graph, and reuses the project's config/DI/persistence conventions. The accidental-import risk is handled structurally (processor module only in the worker module graph) plus a guard test.

**Decision:** A (Dedicated worker container booting a Nest application context with a worker-only processor module)

---

## TD-06: FFmpeg Invocation

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The worker must extract duration/metadata (ffprobe) and generate a thumbnail (ffmpeg). The tools are the FFmpeg suite binaries; the decision is how Node invokes them.

**Options:**

### Option A: `child_process.spawn` of `ffprobe`/`ffmpeg` directly (binaries from the container image)
- The worker spawns `ffprobe -v error -print_format json -show_format -show_streams <input>` and parses stdout JSON; thumbnails via `ffmpeg -ss <t> -i <input> -frames:v 1 ...`. Binaries come from the worker image (`apt-get install ffmpeg`).
- **Pros:** No wrapper library — the FFmpeg CLI is the stable, documented interface; every flag from official FFmpeg docs works as-is. `spawn` streams stdout (JSON metadata) without shell injection risk (no shell string interpolation; args array). Deprecated-wrapper risk eliminated. Failure semantics are simple: non-zero exit code + stderr.
- **Cons:** Boilerplate around spawn (collect stdout/stderr, await close, timeout/kill). No fluent API — command construction is manual. Must ensure the binary exists in the image (Dockerfile change).

### Option B: fluent-ffmpeg wrapper
- The classic fluent API over ffmpeg/ffprobe.
- **Pros:** Ergonomic builder API; built-in promise/event handling; widely documented in tutorials.
- **Cons:** **Officially deprecated and unmaintained** — its README states it "no longer maintained and no longer works properly with recent ffmpeg versions" and the repository is read-only. Adopting a dead wrapper in 2026 for a greenfield project is a maintenance liability, especially for the newest ffmpeg builds in Debian-based images.

### Option C: ffmpeg-static / ffprobe-static npm packages
- npm packages that ship prebuilt static binaries.
- **Pros:** Binaries guaranteed present without touching the Dockerfile; version pinned in `package.json`.
- **Cons:** Large platform-specific npm dependencies; adds a binary-download step to installs; another dependency to keep patched for CVEs (Debian's ffmpeg is security-updated with the base image). Redundant in a container where `apt-get install ffmpeg` is one line.

**Recommendation:** **Option A (direct spawn, image-provided binaries)** — the FFmpeg CLI is the canonical stable API; direct spawn is dependency-free, injection-safe, and avoids committing to a deprecated wrapper. The spawn wrapper (await exit + stdout collection + timeout kill) is a small, testable utility.

**Decision:** A (child_process.spawn with container-provided ffmpeg/ffprobe)

---

## TD-07: Worker Media Input Access

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** ffprobe/ffmpeg need to read a video of up to 10GB stored in MinIO. How the tools access the bytes determines processing latency, disk usage, and memory profile.

**Options:**

### Option A: HTTP input - presign a GET URL on the internal endpoint and pass it as the ffmpeg/ffprobe input
- The worker presigns a short-lived `GetObject` URL using the internal Docker endpoint (`http://storage:9000`) and passes the URL as the input argument. FFmpeg's HTTP demuxer issues ranged GETs and seeks on its own (documented behavior; verified by the community and FFmpeg docs for http(s) inputs).
- **Pros:** No local disk usage; no 10GB download — ffprobe reads only what it needs to parse headers (moov/boxes), and `-ss <t>` thumbnail extraction seeks to the frame with ranged reads. Fast startup (no full download before processing). Nothing to clean up.
- **Cons:** Depends on FFmpeg's http seek behavior (works for mp4/webm/mkv over S3-presigned ranged GETs; the moov position influences how much is read). Requires the internal presigning path in the worker (already available via the shared `StorageModule`).

### Option B: Full download to a temporary file, then process locally
- The worker streams the object to `/tmp/<videoId>.mp4` via `GetObject`, runs ffprobe/ffmpeg on the local file, deletes it after.
- **Pros:** Local-file processing is the most predictable path for ffmpeg (full seek, no HTTP quirks). Works regardless of moov placement.
- **Cons:** Downloads 10GB before extracting metadata that lives in the file's first/last few MB — worst-case latency and disk usage. Temp-file lifecycle management (size limits, cleanup on crash). Doubles the I/O per processed video.

### Option C: Partial download (leading byte range) to a temp file
- Download only the first N MB and process the partial file.
- **Cons:** Only decodable if the mp4 index (`moov`) is at the front; files with trailing moov are undecodable from a prefix — fragile heuristic, rejected as a standalone strategy.

**Recommendation:** **Option A (HTTP presigned input)** — metadata extraction and single-frame thumbnail extraction are exactly the "sparse read" workloads HTTP inputs serve best: no full download, no temp files, no cleanup. The FFmpeg http demuxer's ranged-seek behavior covers mp4/webm/mkv regardless of moov position (it seeks to the index wherever it is). If a pathological input ever fails over HTTP, the processor's error path (status `error`) surfaces it — no silent degradation.

**Decision:** A (ffmpeg/ffprobe read a short-lived presigned URL on the internal storage endpoint)

---

## TD-08: Unique Video URL Identifier

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a short, URL-safe, permanently unique identifier for its public URL (the future `/watch/{id}` page and the public stream/download endpoints). The project plan warns: "cada vídeo precisa de uma URL curta e única que nunca conflite com outro vídeo". The internal primary key is a UUID (36 chars, project convention) — too long/ugly for a shareable public URL, and the plan explicitly asks for "curta".

**Options:**

### Option A: nanoid (v3, CJS) with a custom alphanumeric alphabet, 11 chars
- Generate `urlId = customAlphabet('A-Za-z0-9', 11)()` at draft creation; store with a `UNIQUE` constraint; on the (astronomically rare) collision, regenerate. 11 alphanumeric chars ≈ 65.5 bits of entropy.
- **Pros:** YouTube-scale proof: 11 chars from ~64 symbols is the same magnitude YouTube uses for billions of videos — collision probability is negligible for any realistic scale, and the DB unique constraint + retry loop makes even that case correct. Short, unambiguous (no `-`/`_` to mistype), safe in URLs and filenames. nanoid is the canonical library for this job (tiny, audited).
- **Cons:** New (tiny) dependency; must pin **nanoid v3** — v5+ is ESM-only while this codebase compiles to CommonJS (ESM-only imports would break `ts-jest`/CJS runtime). A second identifier besides the UUID `id` (public vs. internal — intentional, but a distinction to document).

### Option B: UUID (reuse the primary key)
- Use the existing `id` UUID as the public identifier.
- **Pros:** Zero new code; identifier is already unique.
- **Cons:** 36 chars of hex+dashes is not "curta" — directly violates the plan's short-URL requirement; ugly in shareable links; reveals the internal PK in public URLs.

### Option C: Custom base62 encoder over `crypto.randomBytes`
- Hand-roll: `crypto.randomBytes(8)` → base62 string of 11 chars.
- **Pros:** No dependency.
- **Cons:** Reimplements what nanoid already is (alphabet handling, collision-safe sizing, tests). Hand-rolled crypto-adjacent code for no gain — the "not invented here" tax.

**Recommendation:** **Option A (nanoid v3, 11-char alphanumeric custom alphabet)** — matches the plan's "curta e única" requirement with YouTube-proven collision math, backed by a DB unique constraint with regeneration on collision. Pin v3 (last CommonJS release) for compatibility with the project's CJS compilation — the trade-off is documented and confined to one small utility.

**Decision:** A (nanoid v3, `customAlphabet`, 11 chars, unique column with retry)

---

## TD-09: Storage Bucket & Key Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** S3-compatible storage (MinIO locally, S3 in production) is a given from the architecture. The open choices: bucket topology, key naming, and bucket readiness (creation + CORS for browser-direct uploads). Keys must never collide, must be cheap to derive from a video, and must not trust client-supplied paths.

**Options:**

### Option A: Single bucket, domain-prefix keys derived from the video UUID
- One bucket (e.g., `streamtube`), keys `videos/{videoId}/original.{ext}` and `videos/{videoId}/thumbnail.jpg`. The extension comes from a server-side whitelist map of allowed content types (never from the raw client filename). Bucket is created idempotently at bootstrap (`CreateBucket` ignoring "already owned by you"). Browser-direct part uploads rely on server-level CORS — current MinIO releases do not implement the S3 bucket-CORS API, so CORS is configured via the `MINIO_API_CORS_ALLOW_ORIGIN` environment variable (wildcard by default; a bucket CORS policy would be applied via infrastructure tooling on real S3).
- **Pros:** One bucket to create/secure/monitor; lifecycle rules can target all media in one place. UUID-based keys are collision-free by construction and opaque to clients (no filename trust, no path traversal — the client filename is stored in the DB for display only). Predictable key derivation in both API and worker from the video row. Namespace prefix leaves room for future media kinds (avatars, etc.).
- **Cons:** Videos and thumbnails share policy/billing surface (fine at this scale; separable later by prefix or bucket migration).

### Option B: One bucket per media type (`streamtube-videos`, `streamtube-thumbnails`)
- Separate buckets for videos and thumbnails.
- **Pros:** Independent lifecycle/retention policies (thumbnails can expire independently); separate access policies possible.
- **Cons:** Two buckets to create/secure/CORS-configure; cross-bucket orchestration in the worker (two clients or endpoint policies); no real policy divergence needed in Phase 03 — premature optimization.

**Recommendation:** **Option A (single bucket, `videos/{videoId}/...` prefix, server-derived extension)** — simplest topology that satisfies all Phase 03 needs; key design eliminates collisions and client-path trust by construction; prefix-based growth path documented. Bucket bootstrap (create + CORS) is idempotent code in the shared `StorageModule`, so any runtime (API, worker, test) gets a ready bucket.

**Decision:** A (Single `streamtube` bucket; UUID-scoped keys with whitelisted extensions; idempotent bootstrap with CORS)

---

## TD-10: Video Status Lifecycle & Failure Policy

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The video row needs a state machine that the UI can poll and the worker can drive. The phase brief requires `rascunho → processando → pronto/erro` reflected in the database, and a defined behavior when processing fails (transient vs. permanent).

**Options:**

### Option A: Four-state enum (`draft` → `processing` → `ready` | `error`) driven by the API and worker, with queue-level retries
- `draft` at upload initiation (pre-registration); `processing` when the upload completes (API marks it and enqueues the job); `ready` when the worker finishes (metadata + thumbnail persisted); `error` when the job exhausts its BullMQ attempts (worker's `failed` listener with `attemptsMade === attempts` sets `error` + `error_message`). Between attempts, the video stays `processing`. Reprocessing is idempotent (upsert thumbnail, overwrite metadata).
- **Pros:** Exactly the lifecycle the phase brief prescribes, with each transition owned by the component that knows the truth (API owns draft/processing; worker owns ready/error). Transient failures (S3 hiccup, ffprobe timeout) are retried by BullMQ with exponential backoff without user action; permanent failure is explicit (`error` + message) and pollable. States map 1:1 to user-visible behavior (streamable iff `ready`).
- **Cons:** No finer sub-states (e.g., "uploading 43%") — progress reporting would need a separate mechanism (out of scope; the plan's Phase 03 asks for status, not progress). Failed-then-succeeded races require the idempotency discipline noted above.

### Option B: Granular state machine (draft, uploading, uploaded, queued, processing, ready, failed, …)
- More states capturing every step of the pipeline.
- **Pros:** Finer observability of where a video is stuck.
- **Cons:** States that the client cannot distinguish usefully (uploading/uploaded/queued are all "waiting"); more transitions to maintain and test; drifts from the brief's prescribed `rascunho → processando → pronto/erro`. The extra states duplicate BullMQ's own job states (waiting/active/failed) — two sources of truth for the same fact.

### Option C: Status derived from queue state (no video status column)
- Compute "status" by asking BullMQ for the job state at read time.
- **Pros:** Single source of truth (the queue).
- **Cons:** Requires a queue lookup per status read; jobs are removed on completion (no history) — "ready" and "error" would be unrepresentable; status becomes unobservable after job GC. Directly violates "ciclo de status refletido no banco".

**Recommendation:** **Option A (four-state enum with queue-level retries and DB as source of truth)** — matches the required lifecycle verbatim, keeps the DB as the pollable source of truth, and delegates retry semantics to BullMQ (attempts + exponential backoff) where they are already solved. The `error` state carries a message so the failure is diagnosable without Redis access.

**Decision:** A (PostgreSQL enum `draft|processing|ready|error`; BullMQ `attempts: 3`, exponential backoff, `error` on final failure; idempotent reprocessing)

---

## TD-11: Thumbnail Generation Strategy

**Scope:** Backend

**Capability:** Geração automática de thumbnail a partir de um frame do vídeo

**Context:** A thumbnail must be auto-generated from a frame of the video after upload. The choice of frame, output format/size, and storage destination is needed by the worker.

**Options:**

### Option A: Single frame at ~1 second, scaled JPEG, stored in the same bucket
- `ffmpeg -ss 1 -i <input> -frames:v 1 -vf scale=640:-2 -q:v 2 videos/{videoId}/thumbnail.jpg`. The 1-second offset avoids the common black intro frame. Width capped at 640, aspect preserved (`-2` keeps even height). JPEG at quality 2 is small and universally supported. Stored via the shared `StorageModule` alongside the video.
- **Pros:** Deterministic, cheap (single decoded frame with input seeking — `-ss` before `-i` seeks in the demuxer, fast over the HTTP input). A 1s offset dodges black/blank intros without any content analysis. 640px covers card UIs for the foreseeable frontend phases.
- **Cons:** A fixed timestamp can land on a transition/black frame for some videos — acceptable for Phase 03 (Phase 04 will allow custom thumbnails, per the project plan). No content-aware selection without far heavier processing.

### Option B: First frame (0s)
- `-ss 0 -frames:v 1`.
- **Pros:** Simplest possible.
- **Cons:** Frequently black/blank frames on real-world encodes (encoder delay, fade-ins) — visibly poor default thumbnails.

### Option C: Storyboard / multiple thumbnails
- Extract N frames across the duration and pick (or keep all).
- **Cons:** N× the processing cost for a phase that needs exactly one thumbnail; selection heuristics are a project of their own. Premature.

**Recommendation:** **Option A (single frame at ~1s, 640px-wide JPEG, same bucket)** — the standard pragmatic default (fast seek, one frame, small file, universal format), sidestepping the known first-frame pitfalls, with custom thumbnails already planned for Phase 04.

**Decision:** A (`-ss 1`, `scale=640:-2`, JPEG `q:v 2`, key `videos/{videoId}/thumbnail.jpg`)

---

## TD-12: S3 Client Library

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** MinIO exposes the S3 API; production will use real S3. The code must speak S3 with presigning (multipart parts, GET redirects) from both the API and the worker.

**Options:**

### Option A: AWS SDK for JavaScript v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
- The official modular AWS SDK. Works against any S3-compatible endpoint via `endpoint` + `forcePathStyle: true`. Presigning is a first-class package (`getSignedUrl`). Command/response model, typed.
- **Pros:** Official, versioned, security-patched SDK — the same client works against MinIO (dev) and real S3 (prod) with only config changes. Presigner package signs `CreateMultipartUpload`/`UploadPart`/`GetObject` commands exactly as S3 expects (SigV4). Modular imports keep the dependency surface small. Extensive official docs and examples for multipart + presigned flows.
- **Cons:** More verbose than MinIO's high-level SDK (command objects per call). Credentials/endpoint wiring is manual (no preset MinIO defaults).

### Option B: `minio` npm SDK
- MinIO's own JS client with high-level object APIs.
- **Pros:** Ergonomic high-level API (putObject streams, presignedGetObject helpers) with MinIO-native defaults.
- **Cons:** MinIO-flavored API surface — moving to real S3 in production means re-learning/rewriting against AWS SDK or S3-compatible shims (some operations and semantics differ). Double abstraction risk: we target S3 API, and the AWS SDK is its reference implementation. Presigned-multipart orchestration (batch signing part URLs) is not a first-class flow in the high-level API.

**Recommendation:** **Option A (AWS SDK v3)** — the project's stated storage direction is "S3 (compatível) — na prática MinIO em dev, S3 em produção"; the AWS SDK is the reference client for that API, with presigned multipart as a documented first-class flow. One client, two environments, config-only difference.

**Decision:** A (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` with `forcePathStyle`)

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | Message Queue Technology | BullMQ on Redis | A (BullMQ on Redis) |
| TD-02 | Large-File Upload Strategy (10GB) | S3 multipart + presigned part URLs | A (multipart presigned, 16MiB parts, draft pre-registration) |
| TD-03 | Video Streaming Delivery | API proxy with Range support | A (API proxy, 206 Partial Content) |
| TD-04 | Video Download Delivery | Presigned GET redirect | A (presigned GET + attachment, 1h expiry) |
| TD-05 | Video Worker Runtime | Dedicated container (Nest application context) | A (dedicated worker container, worker-only processor module) |
| TD-06 | FFmpeg Invocation | child_process.spawn directly | A (direct spawn, image binaries) |
| TD-07 | Worker Media Input Access | HTTP presigned input | A (presigned GET URL as ffmpeg/ffprobe input) |
| TD-08 | Unique Video URL Identifier | nanoid 11-char alphanumeric | A (nanoid v3, 11 chars, unique + retry) |
| TD-09 | Storage Bucket & Key Organization | Single bucket, UUID-scoped keys | A (bucket `streamtube`, `videos/{id}/…`, idempotent bootstrap + CORS) |
| TD-10 | Video Status Lifecycle & Failure Policy | Four-state enum + queue retries | A (`draft→processing→ready/error`, BullMQ attempts/backoff, DB as truth) |
| TD-11 | Thumbnail Generation Strategy | Single frame at ~1s, JPEG | A (`-ss 1`, `scale=640:-2`, JPEG q2) |
| TD-12 | S3 Client Library | AWS SDK v3 | A (`@aws-sdk/client-s3` + `s3-request-presigner`, path-style) |
