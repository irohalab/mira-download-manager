# Repository Agent Guide

## Development Workflow

- Use `npm run build` for TypeScript validation. This repository has no
  supported `npm test` or lint script; do not invent one or claim tests passed.
- Do not create temporary `tsconfig` files for routine validation. Use the
  checked-in project configuration and report when no focused executable check
  exists.
- Do not run a live database test or start a runtime process unless the user
  requests it. `npm run start` and `npm run start:server` connect to external
  services and perform active orchestration.
- Do not inspect local development database data unless the user explicitly
  requests it. The local database may not contain records relevant to the task;
  use entities, migrations, repository contracts, supplied logs, fixtures, and
  tests as the primary evidence for design and debugging.
- Report commands that passed, commands that failed, and checks that could not
  run. Do not repair unrelated failures.

## Architecture

- [src/main.ts](src/main.ts) starts the downloader daemon, job cleanup, and S3
  bucket setup. [src/WebServer.ts](src/WebServer.ts) is a separate API process
  that also initializes RabbitMQ publishers and download services.
- Follow the existing Inversify bindings and service/repository boundaries.
  Extend an existing entry point rather than adding another top-level process.
- Download workflows can outlive one request or process. Do not introduce
  in-memory coordination where repository state already models the workflow
  without first confirming the deployment is single-instance.
- Runtime dependencies include PostgreSQL, RabbitMQ, S3-compatible storage, and
  the configured qBittorrent or Deluge adapter. Configuration overrides are
  handled by [src/utils/ConfigManagerImpl.ts](src/utils/ConfigManagerImpl.ts).

## Database Safety

- Never run `npm run migrate:sync` or `npm run migrate:sync:silent` without
  explicit approval and a confirmed disposable target. Both commands drop all
  tables and data.
- Treat `migrate:generate`, `migrate:init`, and `migrate:upgrade` as explicit
  database tasks, not validation commands. Review generated SQL for unrelated
  schema changes before keeping a migration.
- Use [README.md](README.md) for runtime prerequisites and
  [pre1migrate.md](pre1migrate.md) for the legacy migration note.