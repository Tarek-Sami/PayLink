# PayLink Official Project Prompt Log (Phase 1 & Phase 2)

> This document serves as the official master AI Prompt Log required by the PayLink Student Brief, preserving Phase 1 entries ([PayLink_Phase1.pdf](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/PayLink_Phase1.pdf) pp. 17–22) and documenting all Phase 2 stages (with full troubleshooting and Red -> Green details preserved in [ai-prompt-log.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/ai-prompt-log.md)). Every entry reflects actual executed work, observed errors, and verified outcomes.

---

## Phase 1 Prompt Summary (Archived in `docs/PayLink_Phase1.pdf`)

- **Entries 1–7 (`2026-11-23` – `2026-11-24`):** Requirements Analysis (Mostafa Bahgat Salah), Design Diagrams (Tarek Osama Farouk), DevOps & Docker Configuration (Tarek), CI Pipeline & Jest ESM Troubleshooting (Tarek), Domain Class Diagram / Pay a Bill Sequence / Use Case Diagram (Omar Ali Abdelrahman). Full verbatim logs remain in [PayLink_Phase1.pdf](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/PayLink_Phase1.pdf) (pages 17–22).

---

## Phase 2 Prompt Log

### Entry 8 — Stage 1 & 2: Architecture Audit, 21-Model Ledger Schema & Core Domain
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 1–2 (Audit, Database Schema & Core Domain)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Audit the repository against Phase 2 business requirements, design a NestJS Modular Monolith + PostgreSQL 17 + Prisma 6.19 schema with ledger accounting (`Decimal`), resolve the refund lifecycle discrepancy (`Failed -> Refunded` vs `Completed -> Refunded`), evaluate the OCI ARM64 deployment host, and implement TDD core domain modules (`PaymentStateMachine`, `WalletService`, `IdempotentPaymentService`).
- **Summary of Answer:** Proposed 8 bounded NestJS modules (`Accounts`, `Catalog`, `Fees`, `Fraud`, `Payments`, `Billers`, `Messaging`, `Notifications`, `Reconciliation`), authored `ADR-001` through `ADR-004`, updated PlantUML diagrams, added the 21-model [schema.prisma](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/prisma/schema.prisma), migration, seed script, and OCI deployment plan (`VM.Standard.A1.Flex`, 2 OCPU, 12 GB RAM).
- **Verdict:** **Fixed & Approved** — Initial schema summary doc reported 19 models while `schema.prisma` contained 21 models; corrected the count mismatch and verified `npx prisma validate`, `npx prisma migrate deploy`, and `npx prisma generate` against isolated `paylink_dev`/`paylink_test` databases without touching `paylink_db`.

### Entry 9 — Stage 3: Business Modules, Fee Strategy, Fraud Chain & Refunds
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 3 (Business Modules)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Implement Accounts/Wallet REST endpoints, Biller Catalog CRUD, Strategy Fee calculation (`Fixed`/`Percentage`/`Tiered`/`Promotion`) + 40% Agent Commission via TDD, Chain of Responsibility Fraud checks, Refund approval/rejection workflows, RBAC guards, and OpenAPI documentation.
- **Summary of Answer:** Implemented all modules, controllers, DTOs, guards, and Swagger annotations while preserving ledger consistency and idempotency keys across HTTP endpoints.
- **Verdict:** **Accepted** — Verified with unit, DB concurrency integration, and Supertest API E2E tests.

### Entry 10 — Stage 4: Biller Adapter Isolation, ElectroCo v1/v2 Mock, AquaCo SOAP & TopUpNet Callbacks
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 4 (Biller Integrations)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Document mock contracts first in `docs/integrations/mock-biller-contracts.md` & `docs/assumptions-and-open-questions.md`, implement `ElectroCoAdapter` (v1 & v2 piasters + `timingSafeEqual` HMAC), `AquaCoAdapter` (SOAP/XML via `fast-xml-parser`), `TopUpNetAdapter` (async `ACCEPTED` + signed callbacks), `BillerAdapterFactory`, `10s` timeout (`UNKNOWN` + held funds), `1/5/15m` status re-query cron, and isolated mock Express servers.
- **Summary of Answer:** Delivered all adapters behind `BILLER_GATEWAY`, created `mock-biller-servers.ts` and `ADR-005`, proving Hard Case 8 (onboarding a 4th biller without touching `PaymentsModule`).
- **Verdict:** **Fixed & Approved** — Fixed three issues surfaced during testing/review: Express 5 wildcard incompatibility (`app.all('/v2/*', ...)` -> `app.use('/v2', ...)`), two `oxlint` `unbound-method` warnings in `payment-status-requery.service.spec.ts`, and missing `nextRetryAt <= now` / atomic `updateMany` lease claim in `PaymentStatusRequeryService`.

### Entry 11 — Stage 5: Transactional Outbox, Live RabbitMQ Verification, Notifications & Reconciliation
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 5 (Messaging, Notifications & Reconciliation)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Implement RabbitMQ (`amqplib`) publisher confirms & DLQ topology, `OutboxRelayService`, `ConsumedEvent` idempotency, SMS/Email/Push Notifications with retry -> `UNDELIVERED`, CSV/JSON Settlement Reconciliation without mutating wallets/payments, and validate against a real RabbitMQ container (`docker-compose.test.yml`) across restarts and crash scenarios.
- **Summary of Answer:** Deployed additive Stage 5 Prisma migration, built `MessagingModule`, `NotificationsModule`, and `ReconciliationModule`, and executed live RabbitMQ restart & crash recovery integration tests (`rabbitmq.integration.spec.ts`, `outbox-reliability.integration.spec.ts`).
- **Verdict:** **Fixed & Approved** — Caught and fixed four real defects during verification: PowerShell UTF-8 BOM in migration SQL (`P3018`), missing `@UseGuards(JwtAuthGuard, RolesGuard)` on new controllers, missing `'error'`/`'close'` auto-reconnect handlers on AMQP connections/channels, and cross-realm `AbortError` `instanceof Error` failure under Jest ESM + `fetch`.

### Entry 12 — Stage 6: 8 Hard Cases, Design Patterns Catalogue, ADRs, Architecture Evolution & Coverage >70%
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 6 (Architecture Validation & Quality Evidence)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Validate all 8 mandatory Hard Cases end-to-end, author `design-patterns-catalogue.md`, `ADR-006`, `architecture-evolution.md`, reproducible NFR/performance benchmark (`performance-and-nfr-report.md`), and lift overall Jest coverage past 70% without filler tests.
- **Summary of Answer:** Added controller/validation specs across all modules, full HTTP concurrency Hard Case 4 & NFR E2E suite (`stage6-hard-cases-nfr.e2e-spec.ts`), and documentation deliverables; raised `test:cov` line coverage from `65.56%` to `75.85%`.
- **Verdict:** **Fixed & Approved** — Fixed cross-suite E2E `paylink_test` cron race by setting `"maxWorkers": 1` in `test/jest-e2e.json` and refined webhook timeout timing (`60ms -> 150ms`) to prevent parallel Jest flakiness. Added before/after/critique sections across all 7 patterns in Stage 7 follow-up audit.

### Entry 13 — Stage 7: Local-Only Full Compose Stack, CI/CD Workflow, `k6` 100 pps Test, Rollback Drill & Deployment Comparison
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 7 (DevOps, Sustained Performance & Documentation)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Verify Git relationship with `develop`, stop on missing official ElectroCo v2 contract until approved to proceed with mock baseline locally, build full Compose stack (`app`, `postgres`, `rabbitmq`, `mock-billers`, `migrator`), prepare CI/CD `.github/workflows/ci.yml` locally (with >70% coverage gate, Postgres/RabbitMQ services, Compose/Docker checks), run `k6` `100 payments/sec` sustained 60s benchmark, test rollback safely in isolation, and create `operations-and-rollback-runbook.md` & `deployment-comparison.md`.
- **Summary of Answer:** Stopped cleanly at the ElectroCo v2 contract check first (`feat/stage2-core-domain` confirmed `0` ahead / `0` behind `develop`), received local-only baseline approval, added `/health` readiness checks on API & mock billers, multi-stage `Dockerfile` (`production` & `migrator`, `USER node`, ARM64+AMD64 Prisma engines), internal-network Compose stack, updated `.github/workflows/ci.yml` + `scripts/ci/check-coverage.mjs`, executed `grafana/k6` 60s sustained load test & isolated rollback verification.
- **Verdict:** **Fixed & Approved (Pending Official ElectroCo v2 Spec)** — Stopped on missing official v2 spec, obtained local mock baseline approval, verified full Compose stack (`GET /health` `200`, non-root `uid=1000`, `linux/arm64` build), rollback drill (`503 -> rollback -> 200`, `0` lost rows), `76.13%` overall / `83.68%` domain coverage, and measured initial `41.12 req/s` baseline in `grafana/k6`.

### Entry 14 — Stage 7.1: Performance Investigation, Controlled Optimization & Working-Tree Audit
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 7.1 (Performance Profiling, Controlled Optimization & Audit)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Investigate why the Stage 7 container benchmark capped at `41.12 req/s` (`app` CPU `669.61%`), profile event loop/queries/DB pool/in-process consumers, implement measurement-backed optimizations without weakening financial invariants, repeat the 60s `k6` benchmark (testing horizontal scaling locally if needed), and audit the full Git working tree and docs.
- **Summary of Answer:** Profiled single & 120-payment execution (`library.js`/`parseEngineResponse` top V8 hotspot, `27` Prisma calls across 2 TXs, 2-process baseline capped at `45.90 pps`). Implemented `CatalogService`/`FeeService` `3s` caches, single-CTE `holdFundsAtomicForUser` & `captureHoldAtomic`, unified Fraud SQL query, `CommissionService` skip on non-agent payments, `PAYLINK_WORKERS_ENABLED` worker separation, and `15s` RabbitMQ healthcheck. Re-measured single container at `83.22 req/s` (+102.4%) and 2 scaled `app` replicas behind Nginx at `88.85 req/s` (`100%` checks) / `98.01 req/s` peak, isolating the remaining gap to Docker Desktop WSL2 `WALWrite`/`WalSync`.
- **Verdict:** **Verified & Honest** — Rejected initial 3-replica / 75-pool configuration after measurement showed worse contention (`75.40 req/s`, `66` `idle in transaction`, `617%` Postgres CPU) than 2 replicas (`DB_CONNECTION_LIMIT=20`, `47` idle / `2` `idle in transaction`), and corrected two Fraud handler names (`AccountBlockedHandler`, `PaymentLimitsHandler`) plus worker/15s healthcheck docs in the runbook and pattern catalogue.

### Entry 15 — Stage 8: Final Submission Audit, Traceability, Final Report & Demo Script
- **Date:** 2026-12-15
- **Author:** Team Lead / Antigravity
- **Stage:** Stage 8 (Final Audit & Submission Package)
- **Tool and Model:** Antigravity IDE Agent
- **Prompt:** Perform final local-only technical and working-tree audit across Wallet atomic CTEs, cache invalidation, worker separation, ElectroCo isolation, README two-command setup, deployment comparison, requirements traceability matrix, <=15-page Final Report, 8-minute timed demo script, and full verification suite.
- **Summary of Answer:** Verified zero cache invalidation gaps across CatalogController/FeesController, wallet atomic CTE duplicate/balance constraints, and full test/coverage parity; updated README.md & deployment-comparison.md; created requirements-traceability.md, PayLink-Final-Report.md, and demo-script.md.
- **Verdict:** **Verified (Local-Only)** — Kept NFR-02 (88.85 req/s clean / 98.01 req/s with 200 failed checks) and CI/CD remote non-execution transparently marked Partially Passed; preserved clean working tree on feat/stage2-core-domain without commits or pushes.

---

## Rejected or Corrected AI Suggestions Summary

For detailed code-level root causes and fixes across rejected/corrected AI outputs, see Section 2 & Section 3 of [ai-prompt-log.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/ai-prompt-log.md):
1. PowerShell `Out-File -Encoding utf8` generating UTF-8 BOM in Prisma migration SQL (replaced with `.NET UTF8Encoding($false)`).
2. Express `app.all('/v2/*', ...)` wildcard incompatibility with Express 5 `path-to-regexp` v8 (replaced with `app.use('/v2', ...)`).
3. Un-leased `PaymentStatusRequeryService` polling without `nextRetryAt <= now` pre-check (fixed with atomic `updateMany` lease claim).
4. Missing controller `@UseGuards(JwtAuthGuard, RolesGuard)` on Stage 5 endpoints (caught by E2E `500`, fixed with explicit guards).
5. `60ms` HTTP webhook timeout flaking under parallel 12-worker Jest runs & cross-realm `AbortError` `instanceof` miss (fixed with structural error extraction + `150ms`/`400ms` margins).
6. Blank `JWT_SECRET` Compose warning & parallel Jest E2E cron contention across shared `paylink_test` (fixed via `maxWorkers: 1` and safe default secret fallback for Compose validation).
7. Scaling `app` to `3` replicas with `DB_CONNECTION_LIMIT=25` (`75+` open pool slots) and `5s` `rabbitmq-diagnostics` polling degraded throughput to `75.40 req/s` (`66` `idle in transaction`, `617%` Postgres CPU); replaced after measurement with `2` replicas (`DB_CONNECTION_LIMIT=20`), `15s` RabbitMQ healthcheck, single-CTE atomic wallet holds/captures, and worker offloading.

---

### Entry 16 — Controlled Optimization & `100+ COMPLETED/s` NFR-02 Achievement (`perf/nfr-100pps`)
- **Prompt Summary:** Investigate and eliminate remaining bottlenecks (`WALWrite`/`WalSync`, `10/s` Outbox relay ceiling, `14` sequential DB round-trips per payment) to sustain `>= 100` verified `COMPLETED` payments/sec for `60s` while strictly preserving `synchronous_commit=on`, wallet `FOR UPDATE` locking, ledger entries, idempotency, fraud controls, and auditability.
- **Outcome:**
  - **Priority 1 (`docker-compose.yml`):** Enabled `shared_buffers=512MB`, `wal_buffers=32MB`, `wal_compression=lz4`, `max_wal_size=4GB`, `commit_delay=1000`, `commit_siblings=4` with `synchronous_commit=on` preserved -> dropped `p95` from `1.80 s` to `227.46 ms`.
  - **Priority 2 (`outbox-relay.service.ts`, `rabbitmq-broker.service.ts`, `idempotent-consumer.service.ts`, `notifications.service.ts`):** Added `250 ms` `FOR UPDATE SKIP LOCKED` Outbox claim + `publishBatch` confirm batching + resilient DB failure handling and `12 -> 4` batched notification queries -> cleared `35,025` backlog and maintained `0` lag mid-load.
  - **Priority 3 (`payment-orchestration.service.ts`, `fraud-handler.ts`):** Fused pre-TX fraud SQL via `CROSS JOIN LATERAL` (`2 -> 1` RTT) and replaced standard non-agent/non-inquiry interactive TX1 & TX2 with single-statement atomic CTEs (`14 -> 4` RTTs) -> cut `idle in transaction` from `47` to `0`, reaching **`99.98 COMPLETED/s`** on 1 replica and **`104.97 COMPLETED/s`** clean zero-drop (`6,301/6,301`, `p95 = 38.52 ms`, `p99 = 64.29 ms`, `114.26 COMPLETED/s` peak) on 2 replicas with all 10 SQL financial invariants verified.
- **Validation / Rejected Shortcuts:** Explicitly rejected `synchronous_commit=off` and skipping wallet row locks or outbox persistence; also verified `crashingRelay.flushPendingEvents` recovery against `outbox-reliability.integration.spec.ts` after fixing uncaught `updateMany` exception handling in batched outbox recording.
