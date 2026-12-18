# PayLink

PayLink is an event-driven modular monolith digital wallet and utility bill payment backend built with **NestJS 12**, **TypeScript 6**, **PostgreSQL 17**, **Prisma ORM (`6.19.0`)**, **RabbitMQ**, **Docker**, **Jest 30**, and **GitHub Actions**.

> **External Contract Notice:** ElectroCo v1/v2, AquaCo SOAP/XML, TopUpNet async callbacks, and settlement CSV/JSON schemas implemented in this repository are **MOCK CONTRACTS** documented in [docs/integrations/mock-biller-contracts.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/integrations/mock-biller-contracts.md) and [docs/assumptions-and-open-questions.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/assumptions-and-open-questions.md).

---

## Architecture Overview

- **Modular Monolith (`src/modules/`):**
  - `Accounts & Wallets`: Ledger-based `Decimal` balances (`AVAILABLE`, `HELD`), atomic PostgreSQL CTE holds/captures (`SELECT ... FOR UPDATE`), releases, refunds, and KYC levels (`BASIC`, `VERIFIED`).
  - `Catalog`: Admin-managed billers, services, required input fields, bounds, and `3s` invalidated runtime cache.
  - `Fees`: Strategy-pattern fees (`Fixed`, `Percentage`, `Tiered`, `Promotion`) and 40% agent commissions.
  - `Fraud`: Chain of Responsibility (`AccountBlockedHandler -> VelocityCheckHandler -> PaymentLimitsHandler`).
  - `Payments`: 8-state machine, idempotency keys, `10s` timeout (`UNKNOWN` + `1/5/15m` re-query), and Support-approved refunds.
  - `Billers`: `BILLER_GATEWAY` + `BillerAdapterFactory` isolating `ElectroCoAdapter` (v1 & signed piaster v2), `AquaCoAdapter` (SOAP/XML), and `TopUpNetAdapter` (async REST + HMAC callbacks).
  - `Messaging`, `Notifications`, `Reconciliation`: Transactional Outbox (`outbox_events`), RabbitMQ topic + DLX queues (`amqplib`), `ConsumedEvent` deduplication, SMS/Email/Push retry -> `UNDELIVERED`, independent CSV/JSON settlement discrepancy detection, and `PAYLINK_WORKERS_ENABLED` role separation (`app` HTTP + dedicated `worker` container).
- See [docs/architecture/architecture-evolution.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/architecture/architecture-evolution.md), [docs/adr/](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/adr/), and [docs/final/PayLink-Final-Report.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/final/PayLink-Final-Report.md).

---

## Prerequisites

- **Node.js**: v22.12+ (or v24+) and **npm**
- **Docker** and **Docker Compose** (v2+)

---

## Environment Configuration

1. Create `.env` from the template:

   ```bash
   cp .env.example .env
   ```

2. Update secrets in `.env` (`POSTGRES_PASSWORD`, `JWT_SECRET`, `RABBITMQ_PASS`, mock biller secrets). Never commit `.env` or real secrets.

| Variable | Used In | Description | Default / Example |
| --- | --- | --- | --- |
| `HOST_API_PORT` / `PORT` | Local & Docker | Public host port & NestJS listen port | `3000` |
| `HOST_PG_PORT` | Docker Compose | Loopback-only (`127.0.0.1`) PostgreSQL host binding | `5432` |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Docker Compose | PostgreSQL credentials | `paylink_user`, `change_me`, `paylink_db` |
| `DATABASE_URL` | Local host only | Prisma PostgreSQL URL pointing to `localhost` for host runs/tests | `postgresql://paylink_user:change_me@localhost:5432/paylink_db?schema=public` |
| `COMPOSE_RABBITMQ_ENABLED` / `RABBITMQ_ENABLED` | Docker / Local | Docker Compose enables RabbitMQ by default (`COMPOSE_RABBITMQ_ENABLED=true`); host-only runs default to `RABBITMQ_ENABLED=false` (in-process bus) | `true` (Compose), `false` (local host) |
| `RABBITMQ_USER`, `RABBITMQ_PASS` | Docker Compose | Internal RabbitMQ credentials (`rabbitmq` service) | `paylink_mq`, `change_me_mq` |
| `SEED_DEMO_ADMIN_PASSWORD` | Optional (`migrator`) | If set (8–72 chars), `prisma/seed.ts` idempotently seeds `demo.admin@paylink.test` (`ADMIN`) with bcrypt hashing | unset by default |
| `ELECTROCO_API_VERSION` | `ElectroCoAdapter` | Selects mock ElectroCo protocol version (`v1` or signed piaster `v2`) | `v2` |

#### Local Development vs. Docker Compose Connections
- **Local development (host machine):** Runs outside Docker and reads `DATABASE_URL` directly from `.env` targeting `localhost`.
- **Docker Compose (`app` container):** `docker-compose.yml` passes `POSTGRES_HOST=postgres`, `RABBITMQ_HOST=rabbitmq`, and internal biller URLs (`http://mock-billers:4001..4003`). At startup, `docker-entrypoint.sh` constructs and URL-encodes `DATABASE_URL` and `RABBITMQ_URL` safely.
- **Do not add `DATABASE_URL` directly to the `app` service environment in `docker-compose.yml`** unless intentionally overriding container URLs. Internal services (`rabbitmq`, `mock-billers`) have **no public host port bindings**; PostgreSQL binds strictly to `127.0.0.1`.

---

## Two-Command Full Stack Startup (Docker Compose)

From a fresh clone, run **exactly two commands**:

```bash
cp .env.example .env
docker compose up --build -d --wait
```

What command 2 handles automatically (without running migrations inside the `app` container):
1. Builds the `production` (`app`, `worker`, `mock-billers`) and `migrator` images.
2. Starts `postgres`, `rabbitmq` (waiting until AMQP port `5672` accepts connections), and `mock-billers` (`ElectroCo :4001`, `AquaCo :4002`, `TopUpNet :4003`).
3. Runs the dedicated one-shot `migrator` init container (`prisma migrate deploy` + idempotent `prisma/seed.ts` for payment policies, default fee rule, and biller catalog) and waits for exit code `0`.
4. Starts `app` (HTTP API on port `3000`, RabbitMQ enabled) and `worker` (Outbox relay + Notifications/Reconciliation consumers) and waits until all health checks report healthy.

*(Optional: to also seed the local `demo.admin@paylink.test` `ADMIN` account, set `SEED_DEMO_ADMIN_PASSWORD` in `.env` before running command 2.)*

### API & Health Endpoints
- **Readiness / Liveness:** `GET http://localhost:3000/health` (verifies PostgreSQL + RabbitMQ)
- **OpenAPI / Swagger UI:** `http://localhost:3000/docs`
- **Container status:** `docker compose ps`

### Stopping Services (Preserving Volumes)
```bash
docker compose down
```
> **Warning:** Never run `docker compose down -v` unless you intentionally want to destroy `postgres_data` and `rabbitmq_data`.

---

## Testing & Quality Commands

```bash
# Build & static analysis
npm run build
npm run lint

# Unit + PostgreSQL/RabbitMQ integration tests + coverage report (enforced >70% via CI)
npm run test:cov
node scripts/ci/check-coverage.mjs

# End-to-End suite (runs sequentially against paylink_test)
npm run test:e2e
```

---

### Test Environment Isolation

Tests never mutate production/development volumes (`paylink_db` / `paylink_dev`):
- **Isolated Test Database (`paylink_test`):** Ensure `DATABASE_URL` points to `/paylink_test` before running `npm run test:e2e` (e.g. `test/helpers/test-db.ts` remaps `paylink_db`/`paylink_dev` -> `paylink_test` for helpers; override `DATABASE_URL` in your shell when running `npm run test:e2e` so `AppModule` also targets `paylink_test`).
- **Isolated RabbitMQ Recovery Broker ([docker-compose.test.yml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-compose.test.yml)):** Start `docker compose -f docker-compose.test.yml up -d --wait` (binds port `5673`) before running `rabbitmq.integration.spec.ts` / `npm run test:cov` so container-restart durability tests remain isolated from the main stack.

---

## Troubleshooting

- **`The table public.users does not exist` during host-only tests:** Docker Compose runs `migrator` automatically before `app` starts; for host-only `paylink_test` runs, set `DATABASE_URL` to `/paylink_test` and run `npx prisma migrate deploy && npx ts-node prisma/seed.ts`.
- **RabbitMQ cold start:** Compose waits on `rabbitmq-diagnostics -q check_port_connectivity` (AMQP port `5672`) before starting `app` and `worker`. Wait for `docker compose up --build -d --wait` to return exit code `0` (`docker compose ps` shows all long-running services `healthy` and `migrator` `Exited (0)`).
- **Port conflict on `3000` or `5432`:** Override `HOST_API_PORT` / `HOST_PG_PORT` in `.env` (or shell env) without changing internal container ports.

---

## Safe Rollback Instructions

1. Preserve persistent volumes (`postgres_data`, `rabbitmq_data` — **never** run `docker compose down -v`).
2. Before deploying a new build, tag the working image (`docker tag paylink-app:local paylink-app:rollback`).
3. If `GET http://localhost:3000/health` returns HTTP `503` or fails verification, roll back immediately without modifying the database schema:
   ```bash
   docker tag paylink-app:rollback paylink-app:local
   PAYLINK_IMAGE=paylink-app:rollback docker compose up -d --no-build --wait app worker mock-billers
   ```
4. Confirm recovery via `GET http://localhost:3000/health` (`200 OK`, `{"status":"ok","checks":{"database":"up","rabbitmq":"up"}}`).

---

## Operations, Rollback & Final Submission Docs

- **Final Report & Traceability:** [docs/final/PayLink-Final-Report.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/final/PayLink-Final-Report.md), [docs/final/requirements-traceability.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/final/requirements-traceability.md), [docs/final/demo-script.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/final/demo-script.md)
- **Health Checks & Rollback Runbook:** [docs/deployment/operations-and-rollback-runbook.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/deployment/operations-and-rollback-runbook.md)
- **Deployment Comparison (Local vs. OCI ARM64 VM vs. Managed):** [docs/deployment/deployment-comparison.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/deployment/deployment-comparison.md)
- **Performance & `k6` Load Report:** [docs/testing/performance-and-nfr-report.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/testing/performance-and-nfr-report.md)
- **Prompt Log & Design Patterns:** [docs/prompt-log.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/prompt-log.md), [docs/architecture/design-patterns-catalogue.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/architecture/design-patterns-catalogue.md)
