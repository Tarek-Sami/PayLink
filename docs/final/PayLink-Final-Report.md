# PayLink — Phase 2 Final Architecture & Engineering Report

> **Project:** PayLink Utility Bill Payment & Wallet Platform (University Advanced Software Engineering Year Work)
> **Stack:** NestJS 12 (`12.0.1`), TypeScript 6 (`6.0.3`), Node.js 22/24, PostgreSQL 17, Prisma ORM `6.19.0`, RabbitMQ (`amqplib`), Jest 30 ESM, Docker Compose, GitHub Actions
> **Scope Notice:** All external biller contracts (**ElectroCo v1/v2**, **AquaCo SOAP/XML**, **TopUpNet Async Webhook**, and settlement file layouts) remain **MOCK ASSUMPTIONS (`MOCK CONTRACT`)** documented in [mock-biller-contracts.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/integrations/mock-biller-contracts.md) and [assumptions-and-open-questions.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/assumptions-and-open-questions.md). All work in this submission was executed strictly locally without commits, pushes, merges, or remote OCI deployment.

---

## 1. Executive Summary

PayLink Phase 2 evolves the Phase 1 NestJS/PostgreSQL/Docker foundation into an **event-driven modular monolith** implementing `22` Prisma database models, `40` Swagger-documented REST endpoints across `14` controllers, double-entry ledger wallet accounting in exact `Decimal` arithmetic (`Money`), an 8-state payment lifecycle machine, three isolated mock biller adapters (including ElectroCo v2 in piasters with HMAC-SHA256 signing), Transactional Outbox + RabbitMQ event delivery, automated SMS/Email/Push retries, and read-only CSV/JSON reconciliation reporting.

Key verification highlights across the final codebase:
- **Financial & Concurrency Integrity:** Zero negative balances or leaked holds verified across Jest PostgreSQL concurrency tests and `28,119` completed `k6` load-test payments (`min(available_balance) = 940.00`, `min(held_balance) = 0.00`).
- **Hard Cases & Patterns:** All `8` mandatory hard cases (`Section 2.7`) and `7` implemented design patterns are verified end-to-end with unit, DB/RabbitMQ integration, and Supertest E2E suites.
- **Performance NFR-02 Achieved:** Following Stage 7.1 (`88.85 req/s`), controlled PostgreSQL WAL/group-commit tuning (`synchronous_commit=on`), batched Outbox/RabbitMQ/Notifications pipelines, and single-statement atomic payment CTEs (`14` -> `4` SQL RTTs) raised sustained 60-second `grafana/k6` throughput to **`104.97 COMPLETED/s`** (`6,301/6,301` verified `COMPLETED` payments, `0` dropped, `0.00%` errors, `p95 = 38.52 ms`, peak **`114.26 COMPLETED/s`**) with zero outbox lag and all 10 SQL financial invariants verified. Remote CI/CD workflows remain locally validated without remote `git push`.

---

## 2. Problem and System Overview

PayLink enables customers (`CUSTOMER`) and retail agents (`AGENT`) to top up digital wallets, inquire bills, calculate dynamic service fees, execute utility/telecom bill payments safely against external providers, receive asynchronous status notifications, and request support-reviewed refunds. Operations (`SUPPORT`) and administrators (`ADMIN`) manage KYC verification, account blocking, dynamic fee/fraud policies, notification retries, daily revenue statistics, and settlement discrepancy reports.

---

## 3. Architecture and Module Responsibilities

PayLink follows an **Event-Driven Modular Monolith** (`ADR-001`, `ADR-002`): eight bounded business modules co-exist in one NestJS deployable (`app` for HTTP traffic with `PAYLINK_WORKERS_ENABLED=false`; `worker` container using the same image with `PAYLINK_WORKERS_ENABLED=true` for background consumers, outbox relay, notification retries, and unknown-payment re-queries).

| Module / Layer | Path | Responsibilities & Logical Tables | Communication Boundary |
| --- | --- | --- | --- |
| **Auth, Audit, Money, Health** | `src/common/` | JWT + `@Roles` RBAC guards, global `AuditService` (`audit_logs`), `Decimal` `Money`, `/health` DB+AMQP probe | Global synchronous NestJS infrastructure |
| **Accounts & Wallets** | `src/modules/accounts/` | `users`, `wallets`, `wallet_topups`, `ledger_entries`; atomic CTE holds/captures, top-ups, KYC (`BASIC`/`VERIFIED`), block/unblock | Exported `AccountsService` & `WalletService` facades |
| **Biller Catalog** | `src/modules/catalog/` | `billers`, `biller_services`, `biller_input_fields`, bounds/flags, `3s` TTL cache invalidated on all admin writes | Exported `CatalogService` |
| **Fees & Commissions** | `src/modules/fees/` | `fee_rules`, `commissions`; Strategy fees (`FIXED`, `PERCENTAGE`, `TIERED`, `PROMOTION`), `3s` invalidated cache, 40% agent commission | Exported `FeeService` & `CommissionService` |
| **Fraud Checks** | `src/modules/fraud/` | `payment_policies`; single-query activity stats + Chain of Responsibility (`AccountBlocked -> Velocity -> PaymentLimits`) | Exported `FraudCheckService` |
| **Biller Integration** | `src/modules/billers/` | `BILLER_GATEWAY` port, `BillerAdapterFactory`, `ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter` (stateless) | Implements `BILLER_GATEWAY` token cleanly |
| **Payments** | `src/modules/payments/` | `bill_inquiries`, `payments`, `payment_holds`, `refund_requests`, `callback_events`; 8-state machine, idempotency, `1/5/15m` re-query | Central orchestrator writing `outbox_events` |
| **Messaging** | `src/modules/messaging/` | `outbox_events`, `consumed_events`; `OutboxRelayService` (`@Cron 5s`), `RabbitMqBrokerService`, `IdempotentConsumerService` | Durable topic `paylink.events` + DLX |
| **Notifications** | `src/modules/notifications/` | `notifications`; SMS/Email/Push template rendering, 3-attempt retry -> `UNDELIVERED`, Support retry endpoint | Subscribes `paylink.notifications.queue` |
| **Reconciliation** | `src/modules/reconciliation/` | `settlement_files`, `settlement_records`, `reconciliation_reports`; CSV/JSON discrepancy detection (read-only on payments/wallets) | Subscribes `paylink.reconciliation.queue` |

---

## 4. Database and Wallet Ledger Design

The PostgreSQL 17 schema (`prisma/schema.prisma`) defines **`22` models** using strict `Decimal(18,2)` monetary columns (`Decimal(18,4)` for fee values and `Decimal(5,4)` for commission rates), normalized foreign keys, uniqueness constraints, and performance indexes (`NFR-01`, `NFR-05`, `ADR-003`):
- **Wallet Concurrency & Non-Negativity:** `wallets` enforces PostgreSQL `CHECK (available_balance >= 0 AND held_balance >= 0)`. `WalletService.holdFundsAtomicForUser` and `captureHoldAtomic` execute single atomic PostgreSQL CTE statements with `SELECT ... FOR UPDATE`, updating `available_balance` / `held_balance`, inserting `payment_holds` (`payment_id @unique`), inserting balanced `ledger_entries`, and writing `audit_logs` in one SQL round-trip.
- **Financial Idempotency Keys:** `payments(user_id, idempotency_key)` unique index guarantees duplicate `Idempotency-Key` submissions cannot create duplicate charges (same-payload returns original payment; mismatched payload rejects with `409 Conflict`). `commissions.payment_id` and `refund_requests.payment_id` uniqueness prevent double commissions and duplicate approved refunds; `callback_events.event_key` prevents duplicate webhook processing; `consumed_events(consumer_name, event_id)` and `notifications(event_id, channel)` prevent duplicate async side effects.

---

## 5. Payment Lifecycle and Biller Integrations

### 5.1 Payment State Machine & Refund Resolution (`ADR-004`)
`PaymentStateMachine` permits strictly validated transitions across 8 states:
`INITIATED -> FUNDS_HELD -> SENT_TO_BILLER -> { COMPLETED | FAILED | UNKNOWN }`; `INITIATED -> REJECTED` (fraud/insufficient balance); `UNKNOWN -> { COMPLETED | FAILED }` (delayed re-query / callback); and `COMPLETED -> REFUNDED` (only via Support-approved refund). `FAILED` automatically triggers `HOLD_RELEASE` back to available wallet balance and remains terminal `FAILED` (resolved during Stage 2 review, documented in `ADR-004`, [payment-state.puml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/payment-state.puml), and [refund-sequence.puml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/refund-sequence.puml)).

### 5.2 External Biller Adapters (`ADR-005`) & Isolated ElectroCo v2 Change Request
- **ElectroCo (`ElectroCoAdapter`, JSON REST — Mock Contract):** Supports `ELECTROCO_API_VERSION=v1` (EGP floats, unsigned legacy keys) and `v2` (`amountPiasters = round(EGP * 100)`, renamed `meterNumber` / `transactionId`, `X-Signature` / `X-Timestamp` / `X-Nonce` HMAC-SHA256 verified with `crypto.timingSafeEqual`). Switching/supporting v2 touches **only** `src/modules/billers/adapters/electroco.adapter.ts`, its config/env keys, `src/mock-billers/`, its adapter spec, and mock contract docs — proving `PaymentsModule`, `WalletService`, `FeeService`, and `CatalogModule` needed zero changes.
- **AquaCo (`AquaCoAdapter`, SOAP/XML — Mock Contract):** Parses envelopes cleanly with `fast-xml-parser`, maps `AQUA_ERR_OVERPAYMENT` cleanly to `FAILED`, and treats malformed XML conservatively as `TIMEOUT` -> `UNKNOWN`.
- **TopUpNet (`TopUpNetAdapter`, Async REST + HMAC Callback — Mock Contract):** Returns HTTP `ACCEPTED` keeping payment `SENT_TO_BILLER` (`heldBalance` intact) until signed webhook delivery (`POST /api/v1/callbacks/topupnet`).
- **Timeout Isolation (`NFR-03`):** Requests abort after `BILLER_TIMEOUT_MS` (`10,000 ms` production default). Timeouts move `SENT_TO_BILLER -> UNKNOWN`, keep funds `HELD`, notify the customer, and schedule atomic `updateMany`-leased status checks at `+1m`, `+5m`, and `+15m` via `PaymentStatusRequeryService`.

---

## 6. Design Patterns Catalogue & Evaluation of AI Suggestions

PayLink applies **seven documented design patterns** inside [design-patterns-catalogue.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/architecture/design-patterns-catalogue.md):

| Pattern | PayLink Problem Solved | Key Repository Locations | Critical Evaluation of AI Code / Fix Applied |
| --- | --- | --- | --- |
| **Adapter** | Hide REST JSON v1/v2, SOAP XML, piasters & HMAC behind uniform gateway | `src/modules/billers/adapters/*`, `biller-gateway.service.ts`, `payments/ports/biller-gateway.port.ts` | Rejected initial raw HTTP `401`/`422` leakage into payments; forced normalized `'COMPLETED'\|'FAILED'\|'TIMEOUT'\|'ACCEPTED'`, mapping invalid HMAC/XML conservatively to `'TIMEOUT'`. |
| **Factory** | Resolve biller adapter dynamically by normalized `billerCode` (`Hard Case 8`) | `src/modules/billers/biller-adapter.factory.ts`, `billers.module.ts` | Replaced silent `undefined` fallback with case-normalized lookup throwing `NotFoundException`, plus explicit `registerAdapter` extension point. |
| **Strategy** | Dynamic decimal fees (`FIXED`, `PERCENTAGE`, `TIERED`) + `PROMOTION` scope precedence | `src/modules/fees/strategies/fee-strategy.ts`, `fee.service.ts` | Rejected JS `number` math in early draft; enforced `Prisma.Decimal` (`Money`) inclusive bracket checks throughout. |
| **State** | Prevent illegal lifecycle edges (e.g. `FAILED -> COMPLETED` or `FAILED -> REFUNDED`) | `src/modules/payments/domain/payment-state-machine.ts` | Rejected Phase 1 `Failed -> Refunded` path (`ADR-004`) and paired state checks with `SELECT ... FOR UPDATE` row locks. |
| **Chain of Responsibility** | Ordered blocked-account -> velocity -> KYC daily limit compliance checks | `src/modules/fraud/handlers/fraud-handler.ts`, `fraud-check.service.ts` | Consolidated redundant pre-queries into one filtered payment scan while preserving short-circuiting on blocked accounts. |
| **Observer / Pub-Sub** | Decouple payment commits from notification delivery & CSV/JSON reconciliation | `src/modules/messaging/rabbitmq-broker.service.ts`, `notifications.consumer.ts`, `reconciliation.consumer.ts` | Initial broker lacked AMQP `'error'`/`'close'` recovery handlers and DLX bindings; added reconnect subscription replay verified by container restart tests. |
| **Transactional Outbox + Idempotent Consumer** | Guarantee zero lost events on crash and zero duplicate side effects on replay | `OutboxRelayService`, `IdempotentConsumerService`, `prisma/schema.prisma` (`OutboxEvent`, `ConsumedEvent`) | Added atomic `notification.updateMany` retry lease claims & cross-realm `AbortError` extraction for resilient Jest ESM `fetch` aborts. |

---

## 7. ADR Summary & Architecture Evolution

Six Architecture Decision Records reside under `docs/adr/`:
- **`ADR-001` Modular Monolith:** Chosen over microservices to preserve ACID transactions and team velocity for a `2`-OCPU host while enforcing module facades.
- **`ADR-002` Inter-Module Communication:** Synchronous DI ports inside transaction boundaries; asynchronous RabbitMQ + Outbox across notifications and reconciliation.
- **`ADR-003` Data Ownership & Ledger Accounting:** Single PostgreSQL 17 instance with logical module ownership, `Decimal` ledger entries, `CHECK >= 0`, and atomic CTE mutations.
- **`ADR-004` Payment Lifecycle & Refunds:** `FAILED` releases holds terminally; only `COMPLETED -> REFUNDED` via Support approval (`refund_requests`).
- **`ADR-005` Biller Isolation & Timeouts:** `10s` HTTP timeout maps cleanly to `UNKNOWN` with held funds and `+1m/+5m/+15m` re-query; all external biller payloads isolated in `BillersModule`.
- **`ADR-006` Transactional Outbox & RabbitMQ:** Durable `paylink.events` exchange, `paylink.events.dlx` dead-lettering, publisher confirms, `ConsumedEvent` dedup, and `PAYLINK_WORKERS_ENABLED` API/worker role split ([architecture-evolution.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/architecture/architecture-evolution.md)).

---

## 8. Eight Mandatory Hard Cases & Test Evidence

Every mandatory hard case (`Section 2.7`) has automated unit, DB/RabbitMQ integration, and HTTP E2E coverage ([hard-cases-matrix.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/testing/hard-cases-matrix.md)):

1. **Duplicate Payment Request:** `idempotent-payment.integration.spec.ts`, `stage6-hard-cases-nfr.e2e-spec.ts` (`10` concurrent identical `POST /payments` returned single `referenceNo` in `320.2 ms`; `409` on payload mismatch).
2. **ElectroCo Timeout (`>10s`):** `electroco.adapter.spec.ts`, `payment-status-requery.service.spec.ts`, `stage4-billers.e2e-spec.ts`, `stage6-hard-cases-nfr.e2e-spec.ts` (`UNKNOWN`, funds held, SMS triggered, delayed `+1m/+5m/+15m` checks).
3. **AquaCo Refusal:** `aquaco.adapter.spec.ts`, `stage4-billers.e2e-spec.ts`, `stage6-hard-cases-nfr.e2e-spec.ts` (`AQUA_ERR_OVERPAYMENT` -> `FAILED`, `HOLD_RELEASE`, reason in `Notification.body`).
4. **Concurrent Wallet Payments:** `wallet.integration.spec.ts`, `stage6-hard-cases-nfr.e2e-spec.ts` (two simultaneous `102.00` payments on `120.00` wallet -> 1 `COMPLETED`, 1 `REJECTED`, `18.00` remaining, `0.00` held).
5. **SMS Provider Outage:** `notifications.service.spec.ts`, `stage5-messaging-notif-recon.e2e-spec.ts` (`503`/abort retried `3x` -> `UNDELIVERED` + audit log while payment remains `COMPLETED`).
6. **Duplicate TopUpNet Callback:** `topupnet.adapter.spec.ts`, `payment-callback.service.spec.ts`, `stage4-billers.e2e-spec.ts` (2nd callback `IGNORED_DUPLICATE`, invalid HMAC `401`, opposing callback after terminal `IGNORED_TERMINAL`).
7. **Reconciliation Discrepancy:** `reconciliation.service.spec.ts`, `stage5-messaging-notif-recon.e2e-spec.ts` (PayLink `FAILED` vs settlement `SETTLED` flags `STATUS_MISMATCH` / `DISCREPANCY_FOUND` cleanly without altering wallets/payments).
8. **Add New Biller (`NFR-04`):** `biller-adapter.factory.spec.ts` + `biller-gateway.service.spec.ts` registers a 4th mock adapter in factory + catalog without changing `PaymentsModule`.

---

## 9. TDD Evidence & Automated Coverage

- **Genuine TDD Process & Caveat:** Earlier Stage 2 first-feature stubs initially produced module-not-found compilation errors before source creation (honestly disclosed during Stage 2 review without rewriting Git history). Subsequent business-behavior Red -> Green -> Refactor cycles across `PaymentCallbackService` concurrent lock serialization, Stage 5 controller `@UseGuards` auth enforcement (`500 -> 200`), cross-realm `fetch` `AbortError` handling, and Fraud/Requery guards were observed failing on business assertions before fixes (`docs/ai-prompt-log.md`).
- **Verification Commands Executed After Final Edit:**
  - `npm run build` (`nest build`) — **Passed**
  - `npm run lint` (`oxlint`, `131` files) — **Passed (`0` warnings, `0` errors)**
  - `npm run test:cov` (`NODE_OPTIONS=--experimental-vm-modules`) — **Passed (`38/38` suites, `138/138` tests, `75.85%` overall lines / `83.12%` domain lines, enforced `>70%` by `scripts/ci/check-coverage.mjs`)**
  - `npm run test:e2e` (`paylink_test`, sequential `maxWorkers: 1`) — **Passed (`6/6` suites, `11/11` tests)**

---

## 10. Performance, Non-Functional Results & Honest Bottleneck Disclosure

Full measurements are documented in [performance-and-nfr-report.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/testing/performance-and-nfr-report.md).

| Benchmark Configuration (`grafana/k6`, `60s`, `TARGET_RPS=100`) | Throughput | Dropped | HTTP Errors | Checks Passed | Latency (`p50` / `p95` / `p99`) | Peak / Mid-Load CPU |
| --- | --- | --- | --- | --- | --- | --- |
| **Stage 7 Baseline (`1` `app` container)** | `41.12 req/s` (`2,645` reqs) | `3,356` | `0.00%` | `100.00%` | `5.76 s / 6.85 s / 7.27 s` | `app 669.61%`, `pg 61.86%` |
| **Stage 7.1 Optimized (`1` `app` + `worker`)** | `83.22 req/s` (`5,136` reqs) | `864` | `0.00%` | `100.00%` | `2.54 s / 3.31 s / 3.90 s` | `app 535.02%`, `worker 230.51%`, `pg 236.07%` |
| **Stage 7.1 Scaled (`2` `app` + `lb` + `worker`, `1500` users)** | `98.01 req/s` (`5,883` reqs) | `118` | `0.00%` | `98.30%` *(200 velocity `REJECTED`)* | `68.02 ms / 715.91 ms / 2.55 s` | `app 202–225%`, `pg 102.51%` |
| **Stage 7.1 Clean Scaled (`2` `app` + `lb` + `worker`, `2500` users)** | `88.85 req/s` (`5,387` reqs) | `614` | `0.00%` | `100.00%` (`10,774/10,774`) | `1.34 s / 3.85 s / 4.68 s` | `app 193–215%`, `pg 103.39%` |
| **Post-Optimization `1` Replica (`1` `app` + `lb` + `worker`)** | `99.98 COMPLETED/s` (`6,001`) | `0` | `0.00%` | `100.00%` | `22.70 ms / 112.39 ms / max 521 ms` | `app 132.7%`, `worker 192.7%`, `pg 110.2%` |
| **Acceptance Clean Scaled (`2` `app` + `lb` + `worker`, `105 pps`)** | **`104.97 COMPLETED/s`** (`6,301`) | **`0`** | **`0.00%`** | **`100.00%` (`12,602/12,602`)** | **`19.39 ms / 38.52 ms / 64.29 ms`** | `app 46–48%`, `worker 197.0%`, `pg 99.9%` |
| **Peak Sustained Scaled (`2` `app` + `lb` + `worker`, `115 pps`)** | **`114.26 COMPLETED/s`** (`6,858`) | `43` | `0.00%` | `100.00%` (`13,716/13,716`) | `97.56 ms / 603.67 ms / 1.89 s` | `app 60–64%`, `worker 180.7%`, `pg 111.9%` |

- **Measurement-Backed Optimizations Across Stage 7.1 & `perf/nfr-100pps`:** `CatalogService`/`FeeService` `3s` invalidated caches; PostgreSQL `wal_buffers=32MB`, `wal_compression=lz4`, `commit_delay=1000`, `commit_siblings=4` with `synchronous_commit=on` strictly preserved; `250 ms` `FOR UPDATE SKIP LOCKED` Outbox relay + `publishBatch` confirm batching + batched `NotificationsService` consumer (`12` -> `4` SQL queries/event); `FraudCheckService` single `CROSS JOIN LATERAL` scan; and single-statement atomic TX1/TX2 SQL CTEs (`14` -> `4` SQL RTTs/payment), cutting mid-load `idle in transaction` connections from `47` to `0` and clearing outbox lag to `0` continuously. (A 3-replica test was earlier rejected at `75.40 req/s` due to `66` `idle in transaction` sessions.)
- **`NFR-02` Acceptance Result:** **PASSED** (`104.97 COMPLETED/s` zero-drop sustained across 60s; `114.26 COMPLETED/s` peak) with all 10 PostgreSQL wallet/hold/ledger/idempotency/outbox invariants and RabbitMQ queue drain checks verified after every run.

---

## 11. CI/CD and Docker Compose Deployment

- **Multi-Service Stack (`docker-compose.yml`):** Starts `postgres` (`17-alpine`, bound loopback-only `127.0.0.1:5432`), `rabbitmq` (`3-management-alpine`, internal only), `mock-billers` (`ElectroCo :4001`, `AquaCo :4002`, `TopUpNet :4003`, internal only), stateless HTTP `app` (`PAYLINK_WORKERS_ENABLED=false`), background `worker` (`PAYLINK_WORKERS_ENABLED=true`), and explicit `migrator` (`--profile ops`). Both `Dockerfile` stages (`production` & `migrator`) include ARM64 + AMD64 Prisma engines and run as non-root `USER node` (`uid=1000`). Credentials are URL-encoded dynamically in `docker-entrypoint.sh`.
- **GitHub Actions (`.github/workflows/ci.yml`):** Defines `build-lint-test` (Node 22, PostgreSQL 17 & RabbitMQ services, isolated RabbitMQ restart test container, build, `oxlint`, `test:cov`, `>70%` coverage gate via `scripts/ci/check-coverage.mjs`, `test:e2e`, `docker compose config --quiet`, and Docker image builds) plus `deploy-local` on pushes to `main`. Because pushes are disabled in this local-only stage, `.github/workflows/ci.yml` has been validated locally but **not executed remotely on GitHub Actions**.

---

## 12. Health Checks and Rollback Evidence

`GET /health` verifies PostgreSQL (`SELECT 1`) and `RabbitMqBrokerService.isConnected()`. During the isolated Stage 7 rollback drill (`paylink-s7`, documented in [operations-and-rollback-runbook.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/deployment/operations-and-rollback-runbook.md)):
1. Baseline `paylink-app:s7-v1` ran healthy non-root (`uid=1000`) with `payments_before_rollback = 3282`.
2. Simulated broken image `paylink-app:s7-bad` returned HTTP `503` causing `docker compose up --wait` failure (`BROKEN_DEPLOY_EXIT=1`).
3. Rolling back via `PAYLINK_IMAGE=paylink-app:s7-v1` restored `GET /health` to HTTP `200` (`ROLLBACK_EXIT=0`, `{"status":"ok","checks":{"database":"up","rabbitmq":"up"}}`) with `payments_after_rollback = 3282` (`0` data loss).

---

## 13. Deployment Comparison

Compared across three options using stated MVP estimates ([deployment-comparison.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/deployment/deployment-comparison.md)):
- **Local Docker Compose (`$0/mo`):** Zero cost, two-command setup, ideal for development and live demos; bounded by laptop hardware, WSL2 disk I/O, and lack of public HA.
- **Oracle Cloud VM (`VM.Standard.A1.Flex`, `2 OCPUs`, `12 GB RAM`, `Ubuntu 24.04 ARM64`, `~$0–$15/mo` Always-Free assumption):** Best staging/MVP balance with Nginx HTTPS (`443`), internal `paylink_net`, `~9 GB` RAM headroom, and scripted `pg_dump` backups; single-VM failure risk and unbenchmarked `k6` throughput (no OCI connection or deployment performed yet).
- **Managed Container + DB + AMQP (`~$60–$150+/mo`):** Multi-AZ HA, auto-scaling, and PITR backups; unnecessarily costly for student MVP scope.

---

## 14. AI Usage Lessons & Prompt Log Summary

Chronological AI entries across Stages 1–8 (`15` master entries in [prompt-log.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/prompt-log.md) and rejected-suggestion case studies in [ai-prompt-log.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/ai-prompt-log.md)) yielded clear lessons:
1. **Treat AI contracts & defaults skeptically:** Express 5 `path-to-regexp` v8 rejected AI's `/v2/*` route wildcard, `Out-File -Encoding utf8` injected a Prisma BOM syntax error, and two Stage 5 controllers omitted auth guards until E2E tests failed.
2. **Test real infrastructure early:** Mocked `amqplib` hid missing AMQP `'error'`/`'close'` recovery listeners until `rabbitmq.integration.spec.ts` restarted a real container; likewise mocked unit latency hid PostgreSQL WAL sync bottlenecks and 3-replica pool thrashing (`75.40 req/s` vs `88.85 req/s`) until measured empirically.

---

## 15. Known Limitations & Future Work

1. **Official External Biller Contracts:** Must replace mock adapters (`ElectroCo`, `AquaCo`, `TopUpNet`, settlement CSV/JSON) once official provider specifications, keys, and sandbox URLs are released (`docs/assumptions-and-open-questions.md`).
2. **Remote CI Execution & OCI Deployment:** Pending explicit Git commit/push approval to trigger `.github/workflows/ci.yml` on GitHub and optional future deployment to the provisioned OCI ARM64 host.