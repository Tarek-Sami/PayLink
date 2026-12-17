# PayLink Phase 2 – AI Prompt Log & TDD Evidence

> All entries below record actual verified work performed on this repository, real issues uncovered during automated verification, rejected/corrected approaches, and honest TDD Red -> Green -> Refactor observations. No historical runs or outputs have been fabricated.

---

## 1. AI Prompt Log (Phase 2)

| # | Date | Stage | Tool / Model | Prompt Summary | Outcome & Verdict |
| --- | --- | --- | --- | --- | --- |
| **1** | 2026-12-15 | Stage 2–3 | Antigravity | Implement Prisma core schema (21 models), Decimal `Money`, ledger-based wallet locks, payment lifecycle state machine, fees, fraud chain, and refunds. | **Accepted with revisions:** Model count mismatch caught in schema review (19 vs 21 documented); fixed documentation and ran `prisma migrate deploy` on isolated `paylink_dev`/`paylink_test` without touching `paylink_db`. |
| **2** | 2026-12-15 | Stage 4 | Antigravity | Implement ElectroCo v1/v2 (piasters + HMAC), AquaCo SOAP/XML, TopUpNet async callbacks, `10s` timeout + `1/5/15m` re-query, and mock biller servers. | **Accepted with review fixes:** Caught and fixed Express 5 wildcard syntax (`app.all('/v2/*', ...)` error -> replaced with `app.use('/v2', ...)`), plus 2 `oxlint` `unbound-method` warnings in `payment-status-requery.service.spec.ts` and a test mock bug where `runInTransaction` created fresh `findUnique` mocks per invocation. |
| **3** | 2026-12-15 | Stage 5 | Antigravity | Harden `PaymentStatusRequeryService` & TopUpNet callbacks, and implement RabbitMQ (`amqplib`), Transactional Outbox, Notifications (`SMS`/`Email`/`Push` + retries), and Reconciliation (`CSV`/`JSON` + discrepancy reports). | **Accepted with fixes:** Review uncovered missing `updateMany` atomic re-query claim & `nextRetryAt <= now` pre-check in `PaymentStatusRequeryService`, plus missing `@UseGuards(JwtAuthGuard, RolesGuard)` on `NotificationsController` and `ReconciliationController` (caught cleanly by `stage5-messaging-notif-recon.e2e-spec.ts` `500` on `request.user`). Also added UTF-8 BOM stripping on PowerShell migration output (`migration.sql`). |
| **4** | 2026-12-15 | Stage 5 Verification | Antigravity | Verify RabbitMQ against a real container (`docker-compose.test.yml`) instead of mocked `amqplib`, test outbox crash/concurrency scenarios, notification timeouts/recovery, and reconciliation duplicates. | **Accepted with fixes:** Adding real RabbitMQ container restart test exposed missing `'error'`/`'close'` EventEmitter handlers & reconnect logic in `RabbitMqBrokerService` and cross-realm `AbortError` (`!(err instanceof Error)`) handling under Node `--experimental-vm-modules` + `fetch`. Fixed both cleanly. |
| **5** | 2026-12-15 | Stage 6 | Antigravity | Validate all 8 official hard cases, author Design Patterns Catalogue, ADRs (`006`), Architecture Evolution, reproducible NFR/performance benchmark, and raise coverage above `70%` without filler tests. | **Accepted & Verified:** Added `payments.controllers.spec.ts`, `notifications.controller.spec.ts`, `reconciliation.controller.spec.ts`, `accounts.controllers.spec.ts`, `catalog.controller.spec.ts`, expanded `reconciliation.service.spec.ts`, and `stage6-hard-cases-nfr.e2e-spec.ts`, lifting `test:cov` overall line coverage from **65.56%** -> **75.85%** (`38/38` suites, `135/135` tests) and E2E suites to `6/6` (`11/11` tests). Adjusted webhook timeout test (`60ms -> 150ms`) to eliminate CPU-contention flakiness under 12 Jest workers. |

---

## 2. Rejected / Corrected AI Suggestions

1. **PowerShell `Out-File -Encoding utf8` for Prisma SQL migration (Rejected / Replaced):**
   Generated a UTF-8 BOM (`\u{feff}`), causing PostgreSQL syntax error `P3018` (`ERROR: syntax error at or near "﻿"`). Rejected PowerShell BOM output and rewrote migration using `.NET UTF8Encoding($false)` without BOM after `prisma migrate resolve --rolled-back`.
2. **Express `app.all('/v2/*', ...)` wildcard middleware (Rejected / Replaced):**
   Express `5.3.0` (`path-to-regexp` v8) rejects bare `*` wildcards (`Missing parameter name at index 5`). Replaced with `app.use('/v2', ...)` and `req.originalUrl` HMAC verification.
3. **Un-leased `PaymentStatusRequeryService` re-queries & unguarded cron overlaps (Rejected / Replaced):**
   Initial implementation only checked `status === UNKNOWN` and `retryCount < 3`, letting concurrent workers or premature direct calls double-consume retries. Added pre-HTTP `nextRetryAt <= checkTime` check, atomic `updateMany` lease (`REQUERY_LEASE_MS = 60_000`), and `OnModuleDestroy` shutdown guards.
4. **Controllers relying solely on `@Roles()` without `@UseGuards(JwtAuthGuard, RolesGuard)` (Rejected / Fixed):**
   `NotificationsController` and `ReconciliationController` initially lacked controller-level `@UseGuards(JwtAuthGuard, RolesGuard)`, caught immediately during E2E execution when `@CurrentUser()` was `undefined`. Added explicit guards to match all protected modules.
5. **Aggressive `60ms` HTTP webhook timeout inside parallel Jest runs (Fixed):**
   `notifications.service.spec.ts` used `NOTIFICATION_TIMEOUT_MS=60`, causing fast `503` test assertions to intermittently abort (`This operation was aborted`) under 12-worker CPU load. Adjusted to `150ms` timeout vs `400ms` mock delay while testing real `AbortController` behavior.

---

## 3. Verified TDD & Red → Green Evidence

> Note on honesty: Earlier Stage 2–4 TDD runs (`PaymentStateMachine`, `WalletService`, `IdempotentPaymentService`, `FeeService`, `CommissionService`, `ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter`, `BillerAdapterFactory`) were implemented sequentially in prior checkpoints; for scenarios below introduced/verified during Stages 5–6, exact observed failures and fixes were executed in this workspace:

1. **Duplicate Callback Concurrency Mock Serialization (`payment-callback.service.spec.ts`):**
   - **Test added:** Concurrent identical TopUpNet callbacks (`Promise.all`) expecting `['IGNORED_DUPLICATE', 'PROCESSED']`.
   - **Observed failure before fix:** Received `['PROCESSED', 'PROCESSED']` because the in-memory `runInTransaction` test stub lacked serialization (`task-704`).
   - **Fix & Refactor:** Added Promise-chain row-lock queue in `makeService` simulating PostgreSQL `FOR UPDATE`, alongside `P2002` recovery.
   - **Passing result:** `payment-callback.service.spec.ts` passes (`5/5` scenarios).
2. **Auth & Guard Enforcement on Stage 5 Controllers (`stage5-messaging-notif-recon.e2e-spec.ts`):**
   - **Test added:** Supertest E2E assertions against `GET /api/v1/notifications` and `POST /api/v1/reconciliation/settlements`.
   - **Observed failure before fix:** HTTP `500` (`Cannot read properties of undefined (reading 'userId')`) because controller lacked `@UseGuards(JwtAuthGuard, RolesGuard)`.
   - **Fix:** Added `@UseGuards(JwtAuthGuard, RolesGuard)` to both `NotificationsController` and `ReconciliationController`.
   - **Passing result:** All Stage 5 E2E tests pass with HTTP `200`/`201` and RBAC enforcement.
3. **Cross-Realm Node `fetch` AbortError Extraction (`notifications.service.spec.ts`):**
   - **Test added:** Real local HTTP timeout (`AbortController`) + `503` outage recovery verifying `lastError` records actual gateway failure text.
   - **Observed failure before fix:** `lastError` fell back to `"Notification delivery failed"` because host-realm `DOMException` / errors from `fetch` under Jest `--experimental-vm-modules` failed strict `error instanceof Error` (`task-878`).
   - **Fix:** Added safe structural `message` property check alongside `error instanceof Error` in `NotificationsService.attemptSend`, and tuned timeout window (`150ms` / `400ms`) for deterministic parallel execution.
   - **Passing result:** `notifications.service.spec.ts` passes (`5/5` tests), accurately storing `"This operation was aborted"` and `"SMS gateway responded HTTP 503"`.
