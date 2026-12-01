# AGENTS.md

> Port of `CLAUDE.md` for agent tools that read `AGENTS.md` (OpenCode, Codex, etc.). `CLAUDE.md` remains the canonical source for the Claude Code foundation (skills, sub-agents) — keep both in sync when changing project rules.

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express). Contains modules for users, channels, videos (upload/processing/streaming), storage (S3/MinIO), a video-processing worker, comments, etc.
- `docs/` — Project documentation, architecture diagrams, and planning.
- `next-frontend/` (Next.js) — not yet initialized

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams from Object Storage
- **API** (Nest.js) → business rules, auth, reads/writes DB, uploads to storage, publishes jobs to queue, sends emails
- **Video Worker** (FFmpeg) → consumes jobs from queue, processes videos, updates DB and storage
- **Database** (PostgreSQL) → users, channels, videos, comments, likes
- **Object Storage** (S3/MinIO) → video files and thumbnails
- **Message Queue** (BullMQ on Redis) → video processing job queue
- **Email Service** (SMTP) → account confirmation and password recovery

## Videos (Phase 03 — Upload and Processing)

The videos module delivers the upload/processing pipeline. Key facts (full decisions in `docs/decisions/technical-decisions-phase-03-videos.md`, plan in `docs/phases/phase-03-videos/`):

- **Upload (up to 10GB):** browser-direct multipart upload to storage via presigned part URLs — the API never receives file bytes. Flow: `POST /videos` (pre-registers a `draft` row owned by the user's channel and opens the S3 multipart session) → `POST /videos/:id/upload/parts` (presigned PUT URLs, batches of ≤128 part numbers) → the client PUTs 16MiB parts straight to storage → `POST /videos/:id/upload/complete` (with the part ETags) finalizes storage, moves the video to `processing`, and enqueues the job.
- **Queue/worker:** BullMQ queue `video-processing` on Redis (job `process`, payload `{ videoId }`, 3 attempts with exponential backoff). The dedicated `video-worker` Compose service boots a Nest application context (`src/worker/main.ts`) whose `VideoProcessingModule` registers the processor — never imported by `AppModule`, so the API only produces jobs. The worker presigns an internal GET URL and runs `ffprobe` (duration/metadata) and `ffmpeg` (thumbnail: frame at ~1s, 640px JPEG) over HTTP — no full-file download.
- **Status lifecycle:** `draft` → `processing` → `ready` | `error` (PostgreSQL enum; `error_message` set when attempts are exhausted). Processing is idempotent (at-least-once delivery).
- **Public delivery:** `GET /videos/:urlId/stream` (anonymous, HTTP Range/206 partial content proxied from storage), `GET /videos/:urlId/download` (302 redirect to a presigned attachment URL, 1h), `GET /videos/:urlId/thumbnail`. Only `ready` videos are publicly observable (others 404). Each video has a unique 11-char `url_id` (nanoid).
- **Storage:** single `streamtube` bucket (created idempotently at bootstrap), keys `videos/{id}/original.{ext}` and `videos/{id}/thumbnail.jpg`; the extension always comes from the server-side content-type whitelist, never from the client file name. AWS SDK v3 with `forcePathStyle` against MinIO in dev and S3 in production.

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `nestjs-api`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.


## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code 
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, 
reviewing, etc.), decompose the request into its underlying subtasks and 
concerns, then identify which available skills match any of them and activate 
those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.