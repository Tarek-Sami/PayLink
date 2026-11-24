# PayLink

PayLink is an Advanced Software Engineering project built with NestJS, TypeScript, PostgreSQL 17, Prisma ORM (`6.19.0`), Docker, Jest, and GitHub Actions.

This repository currently contains the Phase 1 DevOps and application foundation.

## Prerequisites

- **Node.js**: v22.12+ (or v24+) and **npm**
- **Docker** and **Docker Compose** (v2+)

## Environment Configuration

Environment variables are configured via a local `.env` file (which is ignored by Git and Docker).

1. Create `.env` from the template:

   ```bash
   cp .env.example .env
   ```

2. Update the values in `.env` as needed:

| Variable | Used In | Description | Default / Example |
| --- | --- | --- | --- |
| `PORT` | Local & Docker | Port exposed by the NestJS application | `3000` |
| `NODE_ENV` | Local & Docker | Runtime environment (`development` or `production`) | `development` |
| `POSTGRES_USER` | Docker Compose | PostgreSQL database user | `paylink_user` |
| `POSTGRES_PASSWORD` | Docker Compose | PostgreSQL database password (replace placeholder locally) | `change_me` |
| `POSTGRES_DB` | Docker Compose | PostgreSQL database name | `paylink_db` |
| `POSTGRES_HOST` | Docker Compose (`app` service) | Internal Docker Compose hostname for PostgreSQL (set in `docker-compose.yml`) | `postgres` |
| `POSTGRES_PORT` | Docker Compose (`app` service) | Internal PostgreSQL port inside Docker Compose (set in `docker-compose.yml`) | `5432` |
| `DATABASE_URL` | Local development | Prisma PostgreSQL connection string pointing to `localhost` for host runs | `postgresql://paylink_user:change_me@localhost:5432/paylink_db?schema=public` |

#### Local Development vs. Docker Compose `DATABASE_URL`

- **Local development (host machine):** Runs outside Docker and reads `DATABASE_URL` directly from `.env` using `localhost` (for example, `postgresql://paylink_user:change_me@localhost:5432/paylink_db?schema=public`).
- **Docker Compose (`app` container):** `docker-compose.yml` passes `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_HOST` (`postgres`), and `POSTGRES_PORT` (`5432`) to the `app` service. At container startup, `docker-entrypoint.sh` constructs `DATABASE_URL` from those variables while safely URL-encoding credentials.
- **Do not add `DATABASE_URL` to the `app` service `environment` in `docker-compose.yml`** unless you intentionally want to override the generated container URL (for example, to target an external database). Passing `.env`'s `localhost` `DATABASE_URL` into `app` would cause the container to try connecting to itself instead of the `postgres` service, and raw Compose string interpolation does not URL-encode special characters in credentials.

> **Note:** Never commit `.env` or real credentials to version control.

## Running with Docker Compose

Build and start both the PostgreSQL 17 database and the NestJS application:

```bash
docker compose up --build
```

Or run in detached mode:

```bash
docker compose up --build -d
```

Check container status and health checks:

```bash
docker compose ps
```

Once healthy, the API is reachable at:

```text
http://localhost:3000
```

## Stopping Services

Stop and remove the running containers while preserving the PostgreSQL data volume (`postgres_data`):

```bash
docker compose down
```

> **Warning:** Avoid passing `-v` (`docker compose down -v`) unless you intentionally want to delete the `postgres_data` volume and all database data.

## Local Development and Testing

Install dependencies:

```bash
npm ci
```

Run the application locally:

```bash
# Standard start
npm run start

# Watch mode for development
npm run start:dev

# Production build & run
npm run build
npm run start:prod
```

Code quality and testing commands:

```bash
# Build TypeScript output
npm run build

# Run linter (oxlint)
npm run lint

# Format source and test files (prettier)
npm run format

# Run unit tests (Jest)
npm test

# Run end-to-end tests (Jest)
npm run test:e2e
```

## Continuous Integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every `push` and `pull_request` to install dependencies (`npm ci`), build (`npm run build`), lint (`npm run lint`), and run unit and end-to-end tests (`npm test`, `npm run test:e2e`).
