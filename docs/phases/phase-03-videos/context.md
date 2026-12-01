---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-01T09:53:31-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-01T10:11:22-03:00"
  docs/phases/phase-02-auth/context.md: "2026-12-01T09:53:31-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-01T09:53:31-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** gerenciamento/edição de vídeos, rascunho → publicação, painel do canal e páginas públicas (Fase 04); página de visualização, player e contagem de views (Fase 05); categorias, thumbnail customizada e visibilidade público/unlisted (Fase 04). Frontend de upload não faz parte desta fase (backend challenge).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo (metadados + thumbnail), streaming funcionando, URLs únicas geradas, download disponível, object storage + fila + worker subindo via Docker Compose.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — nenhuma tela nesta fase; a interface de vídeo (upload/player) pertence a fases futuras.

**Sequencing notes:** Depends on Fase 01 (base config, Docker, migrations) and Fase 02 (auth, users, channels — vídeos pertencem a um canal).

**Neighbors (for boundary detection only):** Fase 02 (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ on Redis) | bullmq@^6.7.x, @nestjs/bullmq@^11.0.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Large-File Upload Strategy (10GB) | decided | A (S3 multipart + presigned part URLs, 16MiB parts, draft pre-registration) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Video Streaming Delivery | decided | A (API proxy with HTTP Range / 206) | — |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Video Download Delivery | decided | A (Presigned GET redirect, attachment, 1h expiry) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Video Worker Runtime | decided | A (Dedicated worker container, Nest application context) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | FFmpeg Invocation | decided | A (child_process.spawn, image binaries) | — |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Worker Media Input Access | decided | A (HTTP presigned input for ffprobe/ffmpeg) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Backend | Unique Video URL Identifier | decided | A (nanoid v3, 11-char alphanumeric, unique + retry) | nanoid@^3.3.x |
| phase-03-videos/TD-09 | technical-decisions-phase-03-videos.md | Backend | Storage Bucket & Key Organization | decided | A (Single bucket, UUID-scoped keys, idempotent bootstrap + CORS) | — |
| phase-03-videos/TD-10 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle & Failure Policy | decided | A (draft→processing→ready/error, BullMQ retries, DB as truth) | — |
| phase-03-videos/TD-11 | technical-decisions-phase-03-videos.md | Backend | Thumbnail Generation Strategy | decided | A (-ss 1, scale=640:-2, JPEG q2) | — |
| phase-03-videos/TD-12 | technical-decisions-phase-03-videos.md | Backend | S3 Client Library | decided | A (AWS SDK v3, path-style) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-09, phase-03-videos/TD-12 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-05 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-10 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-06, phase-03-videos/TD-07, phase-03-videos/TD-10 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-07, phase-03-videos/TD-11 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-08 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-03 |
| Download do vídeo pelo usuário | phase-03-videos/TD-04 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** BullMQ on Redis — the workload is exactly BullMQ's sweet spot (long-running CPU-bound jobs, retries with exponential backoff, concurrency control, stalled detection), with first-class `@nestjs/bullmq` integration that keeps producers and processors inside the NestJS DI system. Redis is a single small container in dev and a standard managed service in production; the ops requirements (`noeviction`, AOF) are documented by BullMQ's production guide.

**Libraries:** `bullmq@^6.7.x`, `@nestjs/bullmq@^11.0.x` — v11.0.5 is the newest release that is CommonJS (v12 is ESM-only, which Jest 30 cannot require from the project's CJS test runtime) and still peers NestJS 11 + bullmq 6.

### phase-03-videos/TD-02

**Recommendation:** S3 multipart + presigned part URLs — the only option that keeps 10GB of bytes out of the API (the plan's hard requirement), gives per-part resume/retry natively, parallelizes in the browser, and matches the architecture diagram's storage-direct flow. Part size fixed at 16MiB: 10GB ÷ 16MiB = 640 parts — comfortably under S3's 10,000-part limit, while keeping retry granularity and signing payload small.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** API proxy with Range support — Phase 03 needs a streaming contract that is verifiable, authorized, and state-aware; the proxy delivers all three with supertest-friendly behavior and no CORS setup. The bandwidth offload (presigned/CDN) is a production-scale concern registered as a future evolution.

**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** Presigned GET redirect — downloads are the "give me the whole big file" case where the storage-direct path pays off, and the architecture diagram already models the browser talking to storage. The `S3_PUBLIC_ENDPOINT` (default `http://localhost:9000` in dev) handles the inside/outside Docker hostname split; expiry (1h default) bounds the URL's lifetime.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Dedicated container + minimal Nest application context — matches the target architecture, keeps the processing graph physically separate from the HTTP graph, and reuses the project's config/DI/persistence conventions. The accidental-import risk is handled structurally (processor module only in the worker module graph) plus a guard test.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Direct spawn with image-provided binaries — the FFmpeg CLI is the canonical stable API; direct spawn is dependency-free, injection-safe, and avoids committing to a deprecated wrapper (fluent-ffmpeg is unmaintained). The spawn wrapper (await exit + stdout collection + timeout kill) is a small, testable utility.

**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** HTTP presigned input — metadata extraction and single-frame thumbnail extraction are exactly the "sparse read" workloads HTTP inputs serve best: no full download, no temp files, no cleanup. FFmpeg's http demuxer ranged-seek behavior covers mp4/webm/mkv regardless of moov position; pathological inputs surface through the `error` state.

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** nanoid v3 with 11-char alphanumeric custom alphabet — matches the plan's "curta e única" requirement with YouTube-proven collision math, backed by a DB unique constraint with regeneration on collision. Pin v3 (last CommonJS release) for compatibility with the project's CJS compilation.

**Libraries:** `nanoid@^3.3.x`

### phase-03-videos/TD-09

**Recommendation:** Single bucket, UUID-scoped keys — simplest topology that satisfies all Phase 03 needs; key design eliminates collisions and client-path trust by construction (extension from a server-side whitelist map); prefix-based growth path documented. Bucket bootstrap (create + CORS) is idempotent code in the shared `StorageModule`.

**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** Four-state enum with queue-level retries and DB as source of truth — matches the required lifecycle verbatim (`draft` at initiation, `processing` when the upload completes and the job is enqueued, `ready`/`error` by the worker), keeps the DB pollable, and delegates retry semantics to BullMQ (attempts + exponential backoff). The `error` state carries a message so failures are diagnosable without Redis access.

**Libraries:** —

### phase-03-videos/TD-11

**Recommendation:** Single frame at ~1s, scaled JPEG — the standard pragmatic default (fast demuxer seek, one decoded frame, small file, universal format), sidestepping the known first-frame pitfalls; custom thumbnails are already planned for Phase 04.

**Libraries:** —

### phase-03-videos/TD-12

**Recommendation:** AWS SDK v3 — the project's stated storage direction is "S3-compatible: MinIO in dev, S3 in production"; the AWS SDK is the reference client for that API, with presigned multipart as a documented first-class flow. One client, two environments, config-only difference.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, zero custom wiring, native string-to-number coercion.

**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — Clear file boundaries per domain, typed injection via `ConfigType<typeof xxxConfig>`, natural scalability. The `registerAs()` factory is dual-purpose: DI token + plain importable function.

**Libraries:** —

### phase-02-auth/TD-02

**Recommendation:** Custom guards with `@nestjs/jwt` only (no Passport) — decided in Phase 02 to keep the dependency surface smaller. Phase 03 inherits the `JwtAuthGuard` (global via `APP_GUARD`), the `@Public()` opt-out decorator, and the `@CurrentUser()` parameter decorator.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-06

**Recommendation:** class-validator + class-transformer — the documented NestJS approach via the global `ValidationPipe({ whitelist, forbidNonWhitelisted, transform })`. Phase 03 DTOs (upload initiation, part signing, completion) inherit this validation pipeline.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Custom Domain Exception Filter — machine-readable error codes in `{ statusCode, error, message }`. Phase 03 domain errors (video not found, invalid state, oversized file, unsupported type) extend the same `DomainException` base and are rendered by the same global filters.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** @nestjs/throttler registered globally (`ThrottlerGuard` via `APP_GUARD`, 10 req/min default). Phase 03 must scope its own limits: streaming endpoints receive multiple range requests per playback and require route-level `@Throttle`/`@SkipThrottle` overrides.

**Libraries:** `@nestjs/throttler@^6.x`

## Inherited Conventions

- Config uses `@nestjs/config` with namespaced `registerAs(name, ...)` factories — one file per domain in `src/config/`, validated by a Joi schema in `src/config/env.validation.ts` via `ConfigModule.forRoot({ validationSchema })`. _(from phase 01)_
- Config injected via `@Inject(xxxConfig.KEY)` + `ConfigType<typeof xxxConfig>`; the factory is also a plain callable for non-DI contexts. New env vars must extend the Joi schema and `.env.example`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` with `autoLoadEntities: true`, `synchronize: false`; migrations are versioned files in `src/database/migrations/`, generated and run via the `typeorm-ts-node-commonjs` scripts. _(from phase 01)_
- Docker Compose is the runtime for everything: connections use the Compose service name as host (`db`, `mailpit`, …), never `localhost`; every new service needs a healthcheck and explicit `depends_on` in consumers. _(from phase 01)_
- Entities: `@Entity` with plural snake_case table name, uuid PK, explicit snake_case columns, `created_at`/`updated_at` auto columns, FK column `<entity>_id` with `@JoinColumn`, PG enums for closed vocabularies, indexes declared on the entity and mirrored in the migration. _(from phase 02)_
- Repository pattern via `TypeOrmModule.forFeature([Entity])` + `@InjectRepository(Entity)`; writes use `create()` + `save()`; transactions via `dataSource.transaction(manager => ...)` when atomicity lives in one domain, compensation across domains. _(from phase 02)_
- Domain errors extend `DomainException` (code + httpStatus + message) and are rendered by the global `DomainExceptionFilter` as `{ statusCode, error, message }`; validation failures render as `VALIDATION_ERROR` with message array. Controllers stay thin — no try/catch. _(from phase 02)_
- `JwtAuthGuard` is global via `APP_GUARD` in `AuthModule`; all routes require auth unless decorated `@Public()`; the user payload reaches controllers via `@CurrentUser()` (`{ sub, email }`). _(from phase 02)_
- `ThrottlerGuard` is global (10 req/min per IP); high-frequency routes need `@SkipThrottle()`/`@Throttle()` overrides; e2e suites clear `throttlerStorage.storage` in `beforeEach`. _(from phase 02)_
- Test contract: `*.spec.ts` (unit, no I/O) next to source, `*.integration-spec.ts` (real DB/infra) next to source, `*.e2e-spec.ts` (supertest) in `test/`; unit+integration suites run with `--runInBand`; tests share the Compose DB and truncate via `cleanAllTables()`. _(from phase 02)_
- Controllers document routes with `@ApiTags`, `@ApiOperation`, `@ApiResponse` (error responses reference `ApiErrorEnvelope`), and `@ApiBearerAuth('access-token')` on protected routes; API payload fields are snake_case. _(from phase 02)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| (none — all Phase 03 capabilities are backend and in scope) | — | — | — |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` Skill for layer requirements per artifact type in `nestjs-project/`. Phase 03 introduces new artifact kinds beyond Phase 02's: a queue producer (service unit + integration with real Redis), a storage service (integration against real MinIO), a worker processor (integration with real ffprobe/ffmpeg on a synthetically generated video), HTTP-range streaming (e2e asserting 206/416 semantics), and the full upload → process → stream pipeline (e2e against real Redis/MinIO/Postgres). Specific layer coverage by SI is recorded in `progress.md`.
