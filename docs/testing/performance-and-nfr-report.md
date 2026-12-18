# PayLink Phase 2 – Performance & Non-Functional Validation Report

## 1. Test Environment

- **Host OS & Runtime:** Windows host running Node.js `v24.11.1`, NestJS `12.0.1`, Prisma ORM `6.19.0`, Jest `30.x` (`--experimental-vm-modules`).
- **Database:** Isolated `postgres:17-alpine` container (`paylink-postgres` on `localhost:5432`, isolated `paylink_test` database).
- **Message Broker:** Isolated `rabbitmq:3-management-alpine` container (`paylink-rabbitmq-test` via `docker-compose.test.yml` on `127.0.0.1:5673`).
- **Mock Billers:** Local in-process Express servers (`ElectroCoMockApp` v2 signed JSON, `AquaCoMockApp` SOAP/XML, `TopUpNetMockApp` async REST) bound on loopback `127.0.0.1:0`.

> **Measurement Disclaimer:** Results below reflect a single-node local developer machine running Docker Desktop on Windows rather than a multi-instance OCI Linux production cluster (`VM.Standard.A1.Flex`). `k6` is not installed on this workstation; reproducible parallel load checks are implemented directly inside [stage6-hard-cases-nfr.e2e-spec.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/test/stage6-hard-cases-nfr.e2e-spec.ts), [rabbitmq.integration.spec.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/messaging/rabbitmq.integration.spec.ts), and [outbox-reliability.integration.spec.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/messaging/outbox-reliability.integration.spec.ts).

---

## 2. Dataset, Request Profile & Measured Results

| Scenario / NFR | Workload & Concurrency Profile | Reproducible Test Suite | Observed / Measured Result | Pass? |
| --- | --- | --- | --- | --- |
| **NFR-01: Concurrent Wallet Safety** | Two simultaneous HTTP `POST /api/v1/payments` (`102.00` EGP total each) against one wallet with `120.00` EGP balance, plus `wallet.integration.spec.ts` DB lock race. | `stage6-hard-cases-nfr.e2e-spec.ts`, `wallet.integration.spec.ts` | Exactly `1 COMPLETED`, `1 REJECTED`; remaining `availableBalance = 18.00`, `heldBalance = 0.00`; zero negative balances or double holds. | **Pass** |
| **NFR-01: Concurrent Idempotency Storm** | `10` simultaneous identical `POST /api/v1/payments` sharing one `Idempotency-Key` (`s6-storm-*`). | `stage6-hard-cases-nfr.e2e-spec.ts`, `idempotent-payment.integration.spec.ts` | All `10` returned HTTP `201` with the **same single `referenceNo`** in **`320.2 ms`** total; zero duplicate ledger charges. | **Pass** |
| **NFR-02: Parallel Payment Throughput** | `30` concurrent `POST /api/v1/payments` distributed across `10` active wallets (`ELECTROCO` v2 HMAC mock). | `stage6-hard-cases-nfr.e2e-spec.ts` | `30/30` succeeded in **`760.9 ms`** (**`39.43` payments/sec** burst), `p50 = 663.1 ms`, `p95 = 750.7 ms`. | **Partial** *(below 100 pps target in single-node dev)* |
| **Outbox Dual-Worker & Flush Speed** | `35` committed `OutboxEvent` rows flushed sequentially via `OutboxRelayService` + concurrent dual-relay DB race. | `stage6-hard-cases-nfr.e2e-spec.ts`, `outbox-reliability.integration.spec.ts` | `35` outbox events flushed in **`1799.5 ms`** (`0` failures); dual concurrent workers produced exactly `1` `ConsumedEvent` and `3` notifications. | **Pass** |
| **RabbitMQ Durability & Restart Recovery** | Publish persistent messages (`deliveryMode: 2`), `RETRY_REQUEUE`, DLX routing, hard restart via `docker compose -f docker-compose.test.yml restart rabbitmq-test`. | `rabbitmq.integration.spec.ts` | Full suite (`checkExchange`/`checkQueue`, confirms, manual `ack`/`nack`, DLQ routing, restart recovery) passed in **`19.90 s`** with zero lost messages. | **Pass** |
| **Reconciliation Batch Latency** | Ingest & match `100`-row CSV settlement batch (`POST /api/v1/reconciliation/settlements`). | `stage6-hard-cases-nfr.e2e-spec.ts` | Parsed, matched, persisted `SettlementRecord`s + `ReconciliationReport`, and flushed outbox in **`868.4 ms`**. | **Pass** |
| **NFR-03: Biller Outage Isolation** | ElectroCo forced into `DELAYED_CONFIRM` (> `250 ms` timeout) while AquaCo executes concurrently; SMS gateway forced HTTP `503`. | `stage4-billers.e2e-spec.ts`, `stage5-messaging-notif-recon.e2e-spec.ts` | ElectroCo timed out to `UNKNOWN` while AquaCo completed immediately; SMS outage retired independently without failing completed payment. | **Pass** |
| **NFR-06 / NFR-07: Coverage & Auth** | Repository build, `oxlint`, RBAC guard unit specs, and Jest coverage. | `guards.spec.ts`, `test:cov`, `test:e2e` | Overall `test:cov` line coverage reached **75.85%** (>70% target); protected routes enforce JWT + `@Roles`. | **Pass** |

---

## 3. Bottlenecks & Limitations

1. **Single-Node Dev Throughput (`39.43 pps` vs. `100 pps` `NFR-02`):**
   - Each synchronous payment currently runs `FeeService`, `FraudCheckService` queries (velocity + daily aggregate), Transaction #1 (`HOLD_RESERVE`), synchronous mock biller HTTP + HMAC call, and Transaction #2 (`CHARGE_CAPTURE` + `OutboxEvent`).
   - Windows Docker Desktop virtualization overhead + default Prisma PostgreSQL connection pool size (`10`) caps concurrent DB transactions on a single API instance around ~40 pps under `Promise.all(30)`.
   - **Recommended Remediation for Production / OCI:** Tune PostgreSQL/Prisma `connection_limit`, run multiple NestJS replicas behind Nginx, keep `NotificationsWorker` / `ReconciliationWorker` as separate containers (Stage 7), and execute sustained 60-second `k6` load testing on the native Linux host.
2. **Same-Wallet Serialization:** High concurrency on a *single* wallet serializes intentionally on `SELECT ... FOR UPDATE` (`WalletService.holdFunds`), prioritizing strict financial correctness (`NFR-01`) over per-wallet parallelism.
3. **Outbox Sequential Poll Loop:** `OutboxRelayService` currently iterates pending events sequentially (`1799.5 ms` for `35` notifications dispatched in-process); switching to RabbitMQ async queue delivery removes notification HTTP latency from the relay loop.

---

## 4. Stage 7 Sustained `grafana/k6` 100 pps Container Benchmark

> **Honest Target Status (`NFR-02`):** **Not Reached (`41.12 req/s` sustained vs. `100 req/s` target)** on a single API container instance under Docker Desktop (Windows + WSL2 Linux container runtime). Zero errors and strict financial consistency were maintained throughout.

### Test Setup & Dataset (`scripts/perf/`)
- **Reproducible Scripts:** [prepare-k6-load.mjs](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/scripts/perf/prepare-k6-load.mjs) and [paylink-k6-100pps.js](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/scripts/perf/paylink-k6-100pps.js).
- **Isolated Target Stack:** `docker compose -p paylink-s7` (`app`, `postgres:17-alpine` with `DB_CONNECTION_LIMIT=30`, `rabbitmq:3-management-alpine` with `RABBITMQ_PREFETCH=20`, `mock-billers` running `ELECTROCO` API v2 HMAC JSON).
- **Pre-seeded Dataset:** `1,500` `VERIFIED` customer accounts funded with `1,000.00 EGP` each (`serviceId=1` `ELECTROCO`), distributing requests (`<= 2–4` requests/user/60s) below `VelocityCheckHandler`'s 5-attempts/60s fraud rule. Every HTTP call used a unique `Idempotency-Key` header (`k6-${runId}-${__VU}-${__ITER}`).
- **Runner:** `grafana/k6:latest` attached directly to `paylink-s7_paylink_net` targeting `http://app:3000/api/v1/payments`.

### Measured Results

| Run | Profile | Throughput Achieved | Dropped Iterations | HTTP Error Rate | Checks Passed | Latency (`p50` / `p95` / `p99`) |
| --- | --- | --- | --- | --- | --- | --- |
| **Smoke Verification** | `10 RPS` for `3s` (`maxVUs=80`) | **`10.14 req/s`** (`31` reqs) | `0` | **`0.00%`** (`0/31`) | **`100.00%`** (`62/62`) | `med = 89.17 ms` / `p95 = 333.92 ms` / `max = 431.59 ms` |
| **Sustained 60s Target** | `100 RPS` `constant-arrival-rate` for `60s` (`preAllocatedVUs=80`, `maxVUs=250`) | **`41.12 req/s`** (`2,645` reqs over `64.3s`) | `3,356` *(hit `maxVUs=250`)* | **`0.00%`** (`0/2,645`) | **`100.00%`** (`5,290/5,290`) | `avg = 5.63 s` / `med = 5.76 s` / `p95 = 6.85 s` / `p99 = 7.27 s` |
| **Mid-Load Profile Burst** | `100 RPS` for `10s` (`t=5s` `docker stats` capture) | **`37.26 req/s`** (`606` reqs) | `394` *(hit `maxVUs=250`)* | **`0.00%`** (`0/606`) | **`100.00%`** (`1,212/1,212`) | `avg = 4.77 s` / `med = 4.80 s` / `p95 = 7.53 s` |

### Resource Utilization & Correctness Checks
- **Mid-Load Container Snapshot (`docker stats --no-stream` at `t=5s` during burst):**
  - `paylink-s7-app-1`: **`669.61% CPU`**, `117.7 MiB` RAM (`1.49%`)
  - `paylink-s7-postgres-1`: **`61.86% CPU`**, `171.7 MiB` RAM (`2.17%`)
  - `paylink-s7-mock-billers-1`: **`3.33% CPU`**, `54.93 MiB` RAM (`0.69%`)
  - `paylink-s7-rabbitmq-1`: **`0.59% CPU`**, `133.6 MiB` RAM (`1.70%`)
- **Post-Run Financial & Queue Verification (`psql` + `rabbitmqctl list_queues`):**
  - All `2,676` payments (`31` smoke + `2,645` 60s run) recorded status `COMPLETED`.
  - Wallet invariant check across `3,000` wallets: `min(available_balance) = 952.00`, `min(held_balance) = 0.00` (zero negative balances or leaked holds).
  - RabbitMQ queues (`paylink.notifications.queue`, `paylink.reconciliation.queue`, `.dlq` queues): all drained to `0` ready / `0` unacknowledged messages.

### Measured Bottleneck Conclusion
- The bottleneck is **inside the single `app` container (`669.61% CPU`)**, not PostgreSQL (`61.86% CPU`), RabbitMQ (`0.59% CPU`), or `mock-billers` (`3.33% CPU`).
- Each payment executes pre-transaction catalog/fee/fraud queries plus two serializable/locked Prisma transactions and audit/outbox writes (~25–30 Prisma Query Engine IPC round-trips), sharing Node.js CPU and Prisma Rust Query Engine threads with in-process RabbitMQ consumers (`NotificationsConsumer` writing 3 `NotificationLog` rows + `DEBUG` logs per payment) and `OutboxRelayService`.
- **Gap Closure Path:** Horizontally scale stateless `app` containers (e.g., 3 replicas behind Nginx) + run dedicated worker mode for RabbitMQ consumers, and optionally cache read-heavy catalog/fee rules with short TTLs.

---

## 5. Stage 7.1 Investigation, Controlled Optimizations & Scaled Re-Benchmark

### Root-Cause Evidence Identified Before Optimizations
1. **In-Process Query Count & V8 CPU Profile:** Profiling `PaymentOrchestrationService.payBill()` directly against `paylink_test` revealed ~27 Prisma operations across 2 interactive transactions per payment (`71.98 ms` uncontended single payment, **`45.87 pps`** on 120 concurrent payments; `eldP95 = 27.51 ms`, `eldMax = 55.21 ms`). V8 `--cpu-prof` confirmed Prisma Query Engine serialization (`library.js` / `parseEngineResponse`) dominated non-startup CPU time.
2. **Database Saturation vs. App Scaling (Pre-Optimization):** Running 2 parallel Node processes against PostgreSQL yielded `23.34 + 22.56 = 45.90 pps` combined (vs. `702.6 writes/sec` raw PostgreSQL single-write baseline), proving sequential interactive TX round-trips saturated Prisma/Postgres before horizontal scaling could help.
3. **Healthcheck & In-Process Consumer Interference:** `rabbitmq-diagnostics -q ping` every `5s` spawned temporary Erlang VMs (`~93–220%` idle CPU spikes), while in-process `NotificationsConsumer` + `DEBUG` stdout logs shared the API event loop.

### Measurement-Backed Optimizations Implemented
- **`CatalogService` & `FeeService`:** Added `3,000 ms` TTL in-memory caches with immediate invalidation on admin writes (`updateBiller`, `createService`, `updateService`, `createFeeRule`, `updateFeeRule`).
- **`WalletService` Atomic CTEs (`holdFundsAtomicForUser`, `captureHoldAtomic`):** Consolidated wallet row `FOR UPDATE` locking, balance updates, `PaymentHold`, `LedgerEntry` double-entry rows, and `AuditLog` inserts into single atomic PostgreSQL CTE round-trips while preserving all unit/integration constraints.
- **`FraudCheckService`:** Combined `VelocityCheckHandler` and `PaymentLimitsHandler` payment scans into a single indexed PostgreSQL `COUNT(*) FILTER / SUM(amount) FILTER` query (`avgFraudMs` dropped from `293.07 ms` to `157.11 ms` across 120 concurrent requests).
- **`CommissionService` & `PaymentOrchestrationService`:** Skipped redundant `payment.findUnique` checks inside TX2 when `agentId === null` or status stayed `SENT_TO_BILLER`.
- **Node Profile Validation (`120` Concurrent Payments Post-Optimization):** 2-process combined throughput jumped from **`45.90 pps`** to **`104.45 pps`** (`54.63 + 49.82 pps`), cutting total CPU/payment by ~43–57%.
- **Worker Offloading & Horizontal Scaling (`scripts/perf/docker-compose.scale.yml`):** Separated `worker` (`PAYLINK_WORKERS_ENABLED=true`) from stateless HTTP `app` (`PAYLINK_WORKERS_ENABLED=false`), set `rabbitmq` healthcheck `interval: 15s`, suppressed `DEBUG` logs in `production`, and tested `2` `app` replicas (`DB_CONNECTION_LIMIT=20` each) behind `nginx:1.27-alpine` (`postgres` `max_connections=250`).

### Before vs. After 60-Second `grafana/k6` Comparison (`TARGET_RPS=100`, `DURATION=60s`)

| Configuration | Throughput Achieved | Dropped Iterations | HTTP Errors | Checks Passed | Latency (`p50` / `p90` / `p95` / `p99`) | Mid-Load CPU (`t=30s`) |
| --- | --- | --- | --- | --- | --- | --- |
| **Stage 7 Baseline (`1` `app` container, unoptimized)** | **`41.12 req/s`** (`2,645` reqs) | `3,356` | **`0.00%`** | **`100.00%`** (`5,290/5,290`) | `5.76 s` / `6.35 s` / `6.85 s` / `7.27 s` | `app = 669.61%`, `pg = 61.86%` |
| **Stage 7.1 Optimized (`1` `app` + `worker`)** | **`83.22 req/s`** (`5,136` reqs) | `864` | **`0.00%`** | **`100.00%`** (`10,272/10,272`) | `2.54 s` / `3.10 s` / `3.31 s` / `3.90 s` | `app = 535.02%`, `worker = 230.51%`, `pg = 236.07%` |
| **Stage 7.1 Scaled (`2` `app` + `lb` + `worker`, `1500` users, VU collision)** | **`98.01 req/s`** (`5,883` reqs) | `118` | **`0.00%`** | `98.30%` *(200 velocity `REJECTED`)* | `68.02 ms` / `532.48 ms` / `715.91 ms` / `2.55 s` | `app-1 = 201.98%`, `app-2 = 225.23%`, `pg = 102.51%` |
| **Stage 7.1 Scaled Clean (`2` `app` + `lb` + `worker`, `2500` round-robin users)** | **`88.85 req/s`** (`5,387` reqs) | `614` | **`0.00%`** | **`100.00%`** (`10,774/10,774`) | `1.34 s` / `3.33 s` / `3.85 s` / `4.68 s` | `app-1 = 215.47%`, `app-2 = 193.50%`, `pg = 103.39%` |

*(Note: Testing `3` `app` replicas with `DB_CONNECTION_LIMIT=25` each reached `75.40 req/s`, lower than `2` replicas, due to `75+` open pool slots causing `66` `idle in transaction` backends and `617.83%` PostgreSQL contention.)*

### Remaining Honest Gap (`NFR-02`)
- **Official Target Status:** **Not fully sustained (`88.85 req/s` clean `COMPLETED` / `98.01 req/s` peak vs. `100.00 req/s` for 60s)** on Windows Docker Desktop WSL2.
- **Measured Remaining Bottleneck:** Application CPU was cut from `669.61%` (saturated) to `~200%` per replica, and mid-load DB connections showed `45` idle / `44` active (`42` waiting simultaneously on **`LWLock: WALWrite` and `IO: WalSync`** across `1.34 GB` block writes). PayLink commits **two durable WAL-synced transactions per payment** (`TX1` hold before biller + `TX2` capture/outbox after biller), so disk `WALWrite`/`WalSync` throughput inside the WSL2 virtual disk limits sustained multi-replica commits slightly below `100 pps`.
- **Correctness Invariants Verified:** Across all `28,119` `COMPLETED` payments (`1,162` velocity `REJECTED`, `5` requery-resolved `FAILED`) and `11,000` wallets, `min(available_balance) = 940.00`, `min(held_balance) = 0.00`, zero negative balances, and `0` ready/unacknowledged/DLQ messages in RabbitMQ.

---

## 6. NFR-02 Achievement: Controlled PostgreSQL WAL, Outbox & SQL Round-Trip Optimization (`perf/nfr-100pps`)

> **Official Target Status (`NFR-02`):** **PASSED (`104.97 COMPLETED/s` clean zero-drop sustained for `60s`; peak `114.26 COMPLETED/s` vs. `100.00 COMPLETED/s` target)** on Docker Desktop WSL2 (`12` vCPUs, `7.72 GiB` RAM, PostgreSQL 17 with `synchronous_commit=on` strictly preserved, active RabbitMQ workers, and mock billers).

### Pre-Optimization Baseline vs. Controlled Iteration Results

All benchmarks below ran against the isolated `paylink-perf` stack (`2,500` seeded `VERIFIED` funded accounts at `1,000.00 EGP` each in round-robin, unique `Idempotency-Key` per request, `NODE_ENV=production`, `RABBITMQ_ENABLED=true`, `ELECTROCO` v2 HMAC mock biller).

| Iteration & Configuration | Target Rate | Completed Payments (`60s`) | Achieved `COMPLETED/s` | Dropped Iterations | HTTP Errors | Latency (`p50` / `p95` / `p99`) | Outbox Backlog After `t=60s` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Baseline RMQ 1-Rep** (`1` app, `DB_POOL=25`) | `100 pps` | `3,807` *(3,813 reqs)* | `62.42 req/s` | `2,187` | `0.15%` | `2.23 s` / `6.91 s` / `max 10 s` | Active backlog |
| **Baseline Clean 2-Rep** (`2` app + LB, `DB_POOL=20`) | `100 pps` | `5,954` | `99.18/s` | `46` | `0.01%` | `61.06 ms` / `1.80 s` / `max 2.36 s` | **`20,971` unpub** (`~10/s` ceiling) |
| **Priority 1A (`docker-compose.yml` PG WAL buffers/lz4)** | `100 pps` | `6,000` | `99.78/s` | `0` | `0.00%` | `139.82 ms` / `448.52 ms` / `max 667 ms` | `29,985` unpub |
| **Priority 1B (+ PG `commit_delay=1000`, `commit_siblings=4`)** | `100 pps` | `6,000` | `99.85/s` | `0` | `0.00%` | `54.53 ms` / `227.46 ms` / `max 529.65 ms` | `35,025` unpub |
| **Priority 2 (Outbox Relay + RabbitMQ + Batched Notifs)** | `100 pps` | `6,001` | `98.99/s` | `0` | `0.00%` | `884.82 ms` / `1.41 s` / `max 1.75 s` | **`0` unpub** (`0` DLQ, live drain!) |
| **Priority 3 — 1 Replica** (`1` app + LB + worker) | `100 pps` | `6,001` | **`99.98/s`** | `0` | `0.00%` | `22.70 ms` / `112.39 ms` / `max 521.06 ms` | **`0` unpub** (`0/0` RMQ) |
| **Priority 3 — 2 Replicas** (`2` app + LB + worker) | `100 pps` | `6,001` | `99.86/s` | `0` | `0.00%` | `42.40 ms` / `159.54 ms` / `442.18 ms` | **`0` unpub** (`1/32` midload -> `0`) |
| **Peak Stress (`2` app + LB + worker)** | `115 pps` | **`6,858`** | **`114.26/s`** | `43` | `0.00%` | `97.56 ms` / `603.67 ms` / `1.89 s` | **`0` unpub** (`0/0` DLQ) |
| **Final Acceptance (`2` app + LB + worker)** | `105 pps` | **`6,301`** | **`104.97/s`** | **`0`** | **`0.00%`** | **`19.39 ms` / `38.52 ms` / `64.29 ms`** | **`0` unpub** (`0/0` RMQ & DLQ) |

### Controlled Optimizations Applied & Verified Safe

1. **Priority 1 — PostgreSQL WAL & Group-Commit Tuning ([docker-compose.yml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-compose.yml)):**
   - Added `shared_buffers=512MB`, `effective_cache_size=1536MB`, `wal_buffers=32MB`, `wal_compression=lz4`, `max_wal_size=4GB`, `min_wal_size=512MB`, `checkpoint_timeout=15min`, `checkpoint_completion_target=0.9`, `commit_delay=1000`, `commit_siblings=4`, `track_wal_io_timing=on` while **strictly preserving `synchronous_commit=on`**.
   - **Impact:** Eliminated `wal_buffers_full` stalls and dropped `100 pps` `p95` latency by **87.4%** (`1.80 s` -> `227.46 ms`) and `wal_sync_time` per 6k payments by ~48.7% (`37.3 s` -> `19.1 s`).
2. **Priority 2 — Bounded Concurrent Outbox Relay, Confirm Batching & Batched Notification Consumer ([outbox-relay.service.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/messaging/outbox-relay.service.ts), [rabbitmq-broker.service.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/messaging/rabbitmq-broker.service.ts), [idempotent-consumer.service.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/messaging/idempotent-consumer.service.ts), [notifications.service.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/notifications/notifications.service.ts)):**
   - Replaced `5s`/50-row Outbox polling (`10/s` ceiling) with `250 ms` `@Interval` back-to-back batching (`200` rows, up to `10` batches/tick), `FOR UPDATE SKIP LOCKED` safe multi-worker claiming, `publishBatch` (chunks of `32` per RabbitMQ publisher-confirm round-trip with per-item fallback on error), and resilient `updateMany` recovery on DB failure.
   - Reduced per-event `NotificationsService` DB queries from `12` to `4` via `consumedEvent.createMany({ skipDuplicates: true })`, `notification.createManyAndReturn`, concurrent provider delivery, and a single batched `notification.updateMany` (`SENT`).
   - **Impact:** Eliminated the `35,025`-event Outbox backlog (`~400` events/sec live worker consumption), lowered mid-load `worker-1` CPU from `681.50%` to `197.01%`, and maintained `0` unpublished Outbox events and `0` queued RabbitMQ messages throughout sustained `105 pps` load.
3. **Priority 3 — Single-Statement Atomic Payment SQL Fusion ([payment-orchestration.service.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/payments/payment-orchestration.service.ts), [fraud-handler.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/src/modules/fraud/handlers/fraud-handler.ts)):**
   - Combined `AccountBlockedHandler` + `VelocityCheckHandler` + `PaymentLimitsHandler` read paths into one indexed `CROSS JOIN LATERAL` query (`2` -> `1` RTT).
   - Replaced interactive TX1 (`BEGIN` + `payment.create` + `holdFundsAtomicForUser` + `payment.update` + `COMMIT`) and TX2 (`BEGIN` + `FOR UPDATE` + `captureHoldAtomic` + `payment.update` + `outboxEvent.create` + `COMMIT`) for standard non-agent, non-inquiry `COMPLETED` payments with single-statement atomic PostgreSQL CTEs (`preparePaymentWithHoldSingleSql`, `finalizeCompletedPaymentSingleSql`), plus `P2010`/`23505` idempotency detection. Strictly preserved `PaymentStateMachine.transition(...)` checks, wallet `FOR UPDATE` row locking, dual `LedgerEntry` rows, `PaymentHold`, `AuditLog`, and `OutboxEvent`.
   - **Impact:** Reduced total DB round-trips per completed payment from `14` -> `4`, cut mid-load `idle in transaction` sessions from `47` -> `0`, lifted `1`-replica capacity from `62.42 req/s` (`p95 = 6.91 s`, `786%` CPU) to **`99.98 COMPLETED/s` (`p95 = 112.39 ms`, `132.72%` CPU)**, and delivered **`104.97 COMPLETED/s`** cleanly on `2` replicas (`app-1 48.25%`, `app-2 46.18%`, `postgres 99.85%`).

### Final Acceptance Financial & Queue Invariant Verification (`accept-2rep-105pps`)

Executed on `paylink-perf` PostgreSQL & RabbitMQ immediately after the `60s` acceptance run (`preMaxId = 67717`, `PRE_WALLET_SUM = 1687396.00`, `POST_WALLET_SUM = 1611784.00`):
- `NEW_PAYMENTS = 6301` (`COMPLETED = 6301`, `0` failed/rejected/unknown), `BAD_COMPLETIONS = 0`
- `NEG_WALLETS = 0`, `DUP_HOLDS = 0`, `DUP_IDEM = 0`, `DUP_LEDGER = 0`, `ORPHAN_HOLDS = 0`, `HELD_MISMATCH = 0.00`
- `PRE_WALLET_SUM - POST_WALLET_SUM = 75612.00 == NEW_COMPLETED_TOTAL (75612.00) == NEW_CAPTURE_SUM (75612.00)`
- `OUTBOX_UNPUB_NOW = 0`, `OUTBOX_MAX_RETRY = 0`, RabbitMQ `paylink.notifications.queue = 0 / 0`, `paylink.reconciliation.queue = 0 / 0`, DLQs = `0 / 0`, `deadlocks = 0`.
