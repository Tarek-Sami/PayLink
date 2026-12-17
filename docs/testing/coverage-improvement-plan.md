# PayLink Phase 2 – Targeted Coverage Improvement Plan

> **Baseline (Stage 4 Exit Verification):** `npm run test:cov` — `25 passed suites`, `94 passed tests`, overall `61.13%` line coverage (`All files`), pulled down by controller wrappers (`test/e2e` targets) and `src/mock-billers/` (exercised in `test:e2e`).
> **Goal:** Strengthen real business-rule and failure-path verification across core financial, fee, integration, and lifecycle modules — pushing domain/service line coverage consistently above `75%–90%` and lifting overall project line coverage above `70%` **without** trivial getters/filler tests.

---

## 1. Prioritized Module Gaps & Target Scenarios

| Target Module / File | Baseline Lines % | Business-Critical Uncovered Branches & Failure Scenarios | Planned Tests |
| --- | --- | --- | --- |
| **`topupnet.adapter.ts`** | `65.38%` | Inquiry validation & missing fields (`phoneNumber`), HTTP 4xx rejection vs 5xx timeout normalization, `queryStatus` (`SUCCESS`, `FAILED`, `ACCEPTED`/pending, network error), `verifyCallback` missing/invalid HMAC signatures, invalid payload fields (`eventId`, `referenceNo`, `status`). | Expand `topupnet.adapter.spec.ts` |
| **`electroco.adapter.ts`** | `76.13%` | v1 & v2 inquiry error mapping (`400`, `401`, invalid response HMAC signature, malformed JSON), v1 & v2 `queryStatus` (`CONFIRMED`/`PAID`, `DECLINED`/`FAILED`, `PROCESSING`, timeout). | Expand `electroco.adapter.spec.ts` |
| **`aquaco.adapter.ts`** | `84.61%` | Overpayment fault code rejection (`AQUA_ERR_OVERPAYMENT`), invalid subscriber SOAP fault, malformed XML payload handling, `queryStatus` timeout/completed/failed transitions. | Expand `aquaco.adapter.spec.ts` |
| **`biller-gateway.service.ts`** | `33.33%` | Port delegation to `BillerAdapterFactory` across `inquire`, `pay`, `queryStatus`, and `verifyAndParseCallback` for registered vs unknown biller codes. | New `biller-gateway.service.spec.ts` |
| **TopUpNet Callbacks (`payment-orchestration.service.ts` & `biller-callback.controller.ts`)** | `73.97%` / `0%` | Success->failure & failure->success out-of-order sequences, concurrent duplicate callbacks (`P2002` & `findUnique` recovery), invalid HMAC signatures, unknown payment reference (`404`), delayed callback after re-query (`COMPLETED -> IGNORED_TERMINAL` and `UNKNOWN -> COMPLETED`), terminal state guards (`REFUNDED`, `REJECTED`). | Expand `payment-callback.service.spec.ts` + `stage4-billers.e2e-spec.ts` |
| **Payment Re-query (`payment-status-requery.service.ts`)** | `77.50%` | `1m / 5m / 15m` timestamp schedule accuracy, 30s cron non-premature execution before `nextRetryAt`, concurrent worker lease/row-lock deduplication, terminal state exclusion, held funds preservation while `UNKNOWN`, unexpected gateway exception recovery. | Expand `payment-status-requery.service.spec.ts` |
| **Fees & Commissions (`fee.service.ts`, `commission.service.ts`)** | `77.58%` / `75.00%` | Non-positive amount rejection, `minAmount`/`maxAmount` range filtering, expired promotion fallback to `SERVICE` rule, missing rule `NotFoundException`, `createFeeRule` / `updateFeeRule` + error branches, `P2002` duplicate commission prevention, `REVERSED` or non-completed commission refusal, customer payment without agent. | Expand `fee.service.spec.ts` & `commission.service.spec.ts` |
| **Payment Orchestration (`payment-orchestration.service.ts`)** | `73.97%` | Missing idempotency key, agent missing `customerId`, customer paying for another user (`ForbiddenException`), bill inquiry mismatch/not found, fraud rejection (`REJECTED` + outbox/audit), insufficient balance (`REJECTED`), `P2002` idempotency race + payload mismatch (`409 Conflict`), fast callback overtaking post-HTTP `SENT_TO_BILLER` finalizer, `getPaymentByReference` ownership enforcement. | Expand `payment-orchestration.service.spec.ts` |
| **Refund Processing (`refund.service.ts`)** | `70.37%` | Unknown payment (`404`), non-owner refund request (`403`), non-`COMPLETED` payment (`400`), duplicate refund request (`P2002` -> `409`), `REJECT` decision audit + status transition, already-reviewed `409 Conflict`, full `APPROVE` refund crediting wallet (`REFUND_CREDIT`), transitioning `COMPLETED -> REFUNDED`, writing `payment.refunded` outbox event, staff vs customer `listRefunds`. | Expand `refund.service.spec.ts` |

---

## 2. Verification Rules & Honest Coverage Reporting

1. Every new test asserts observable financial, state-machine, idempotency, security, or protocol behavior — never artificial coverage stubs.
2. **Coverage Measurement Scope:**
   - `npm run test:cov` reports **Unit + PostgreSQL/RabbitMQ Integration specs (`src/**/*.spec.ts`)** only; it excludes NestJS HTTP E2E suites (`test/*.e2e-spec.ts`), which is why controller wrappers and `src/mock-billers/` show `0%` inside `test:cov` despite being exercised end-to-end.
   - Domain/service business modules (`billers`, `payments`, `accounts`, `fraud`, `fees`, `messaging`, `common/money`) already achieve **70%–96%** line coverage under `npm run test:cov`.
3. **Stage 6 Plan to Lift Overall Repository Coverage > 70% Without Filler Tests:**
   - Add **merged Unit + Integration + E2E coverage collection** (or NestJS `Test` controller validation/RBAC error-path specs for `PaymentsController`, `RefundsController`, `BillerCallbackController`, `NotificationsController`, `ReconciliationController`) so HTTP routing, guards, ValidationPipe DTO rejections, and raw-body HMAC boundaries are reflected directly in reported coverage.
   - Add failure-path tests for remaining uncovered branches in `ElectroCoAdapter` (v1 queryStatus & response validation), `AccountsService` (KYC verification upgrades & block/unblock permissions), and `CatalogService` (admin disable/enable cascades & missing required input field validation).
   - Continue running concurrency, `FOR UPDATE`, `P2002` constraint, and RabbitMQ restart tests against live PostgreSQL (`paylink_test`) and live RabbitMQ (`docker-compose.test.yml`).
