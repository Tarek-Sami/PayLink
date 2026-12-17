# PayLink Phase 2 – Deployment, Health Checks & Rollback Runbook

## 1. Startup Sequence (Local Compose & Self-Hosted Deployment)

PayLink enforces strict dependency ordering and explicit migrations (migrations **never** run automatically during `app` startup):

1. **Infrastructure Readiness:** Start `postgres` (`17-alpine`) and `rabbitmq` (`3-management-alpine`) on internal bridge network `paylink_net`, waiting for native health checks (`pg_isready` and `rabbitmq-diagnostics -q ping`).
2. **Mock Biller Readiness (Dev/Test/Demo):** Start `mock-billers` (`ElectroCo :4001`, `AquaCo :4002`, `TopUpNet :4003`), waiting for all three HTTP `/health` endpoints to return `200 OK`.
3. **Explicit Schema Migration & Seed:** Execute one-off `migrator` target (`npx prisma migrate deploy` and optional `npx ts-node prisma/seed.ts`). Abort deployment if migration fails before starting the new `app` container.
4. **Application & Worker Startup:** Start `app` (`USER node`, port `3000`, `PAYLINK_WORKERS_ENABLED=false`) and `worker` (`USER node`, same `paylink-app` image with `PAYLINK_WORKERS_ENABLED=true` for RabbitMQ consumers, outbox relay, notification retries, and re-query scheduling). Container startup constructs `DATABASE_URL` and `RABBITMQ_URL` safely with URL-encoded credentials in [docker-entrypoint.sh](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-entrypoint.sh) and launches `node dist/main`.

```bash
# Preserve rollback tag before upgrade
docker tag paylink-app:local paylink-app:rollback

# Build, migrate explicitly, and start with --wait health verification
docker compose build
docker compose --profile ops run --rm migrator
docker compose up -d --wait
```

---

## 2. Liveness & Readiness Health Checks

| Component | Endpoint / Command | Interval / Timeout | What It Verifies |
| --- | --- | --- | --- |
| **PayLink API (`app`) & Worker (`worker`)** | `GET http://127.0.0.1:3000/health` (`GET /` preserved for Phase 1 smoke check) | `10s / 5s / start_period 15s / retries 5` | Executes `SELECT 1` against PostgreSQL **and** verifies `RabbitMqBrokerService.isConnected()` when `RABBITMQ_ENABLED=true`. Returns HTTP `503` if degraded. |
| **PostgreSQL (`postgres`)** | `pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"` (`max_connections=250`) | `5s / 5s / retries 5` | Database accepts authenticated TCP connections for the configured DB. |
| **RabbitMQ (`rabbitmq`)** | `rabbitmq-diagnostics -q ping` | `15s / 5s / start_period 15s / retries 10` | Erlang node and AMQP broker are responsive. |
| **Mock Billers (`mock-billers`)** | Concurrent `fetch` to `:4001/health`, `:4002/health`, `:4003/health` | `10s / 5s / retries 5` | All 3 isolated Express mock providers (`ELECTROCO`, `AQUACO`, `TOPUPNET`) are listening inside `mock-billers`. |

---

## 3. Failure Detection

- **Deployment Gate:** `docker compose up -d --wait` exits non-zero if any service transitions to `unhealthy` or times out starting.
- **CI Post-Deploy Verification (`.github/workflows/ci.yml`):** Explicitly probes `GET /health`, `pg_isready`, `rabbitmq-diagnostics -q ping`, and all three mock biller `/health` routes. Any non-zero exit triggers immediate automated rollback in `deploy-local`.

---

## 4. Rollback Procedure & Data Safety

### Safe Image Rollback Steps
1. Verify persistent volumes (`postgres_data`, `rabbitmq_data`) are **never** removed (`docker compose down -v` is strictly forbidden).
2. Re-tag the last verified working image back to active tag (or pass `PAYLINK_IMAGE=paylink-app:rollback`):
   ```bash
   docker tag paylink-app:rollback paylink-app:local
   PAYLINK_IMAGE=paylink-app:rollback docker compose up -d --no-build --wait app worker mock-billers
   ```
3. Confirm recovery via `GET http://127.0.0.1:3000/health` (`200 OK`, `database: "up"`, `rabbitmq: "up"`).

### Data & Migration Safety Rules
- **Expand-and-Contract Migrations:** Database schema changes must remain backward-compatible with the previous `app` release (additive columns/tables/indexes first; never drop columns in the same release as application code updates).
- **Never Down-Migrate Automatically:** Rolling back a failed container image must **not** execute `DROP TABLE` or `prisma migrate reset`, protecting committed `payments`, `ledger_entries`, and `outbox_events`.
- **Pre-Upgrade Logical Snapshot (Recommended):**
  ```bash
  docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" > backup-pre-deploy.dump
  ```

---

## 5. Stage 7 Isolated Rollback Drill Evidence (`paylink-s7`)

Executed cleanly against isolated Compose project `paylink-s7` (`HOST_API_PORT=3100`, `HOST_PG_PORT=55432`) without touching `paylink-app`, `paylink-postgres`, `paylink_postgres_data`, or `paylink-rabbitmq-test`:

1. **Baseline Verified:** `paylink-app:s7-v1` running non-root (`uid=1000(node)`), `/health` HTTP `200`, PostgreSQL count `payments_before_rollback = 3282`.
2. **Broken Release Detection:** Built test failure image `paylink-app:s7-bad` returning HTTP `503` on port `3000`. Deployed via `PAYLINK_IMAGE=paylink-app:s7-bad docker compose -p paylink-s7 up -d --no-build --wait --wait-timeout 30 app`.
   - Observed: `application not healthy after 30s`, `BROKEN_DEPLOY_EXIT=1`, `GET http://127.0.0.1:3100/health` returned `503`.
3. **Rollback Execution & Verification:** Rolled back via `PAYLINK_IMAGE=paylink-app:s7-v1 docker compose -p paylink-s7 up -d --no-build --wait app`.
   - Observed: `ROLLBACK_EXIT=0`, `HEALTH_STATUS=200`, body `{"status":"ok","checks":{"database":"up","rabbitmq":"up"}}`.
   - Data safety verified: `payments_after_rollback = 3282` (`0` lost records), all 4 `paylink-s7` services `Healthy`.
4. **Cleanup:** Destroyed only temporary `paylink-s7` containers/volumes (`docker compose -p paylink-s7 down -v`).
