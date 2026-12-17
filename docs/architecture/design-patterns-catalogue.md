# PayLink Phase 2 – Design Patterns Catalogue

PayLink implements seven classical and enterprise design patterns inside its NestJS Modular Monolith. Each pattern below documents the architectural problem, pre-pattern/naive approach, refactoring prompt & critique, final implementation files, trade-offs, and verified test evidence.

---

## 1. Adapter Pattern (`Structural`)

- **Problem Solved:** Each biller uses a distinct protocol, schema, currency unit, and signing scheme (ElectroCo REST JSON v1/v2 with piasters & HMAC, AquaCo SOAP/XML, TopUpNet async REST & webhook callbacks).
- **Code Before Pattern:** Without `BillerAdapter` + `BILLER_GATEWAY`, `PaymentOrchestrationService.payBill` contained provider-specific `if (biller.code === 'ELECTROCO') ... else if (biller.code === 'AQUACO') ...` HTTP/XML serialization and inline piaster conversion directly inside financial transaction orchestration.
- **AI Refactoring Prompt & Summary:** Prompted to extract a `BillerAdapter` contract (`inquire`, `pay`, `queryStatus`, `verifyCallback`) and a domain `BILLER_GATEWAY` port so `PaymentsModule` stays unaware of REST JSON, SOAP XML, piasters, or HMAC headers.
- **Critical Evaluation of AI Response:** Initial AI suggestion exposed provider-specific raw HTTP status codes (`401`/`422`) to `PaymentOrchestrationService`; this was rejected and fixed so adapters normalize outcomes strictly to `'COMPLETED' | 'FAILED' | 'TIMEOUT' | 'ACCEPTED'`, mapping unparseable responses or invalid response HMACs conservatively to `'TIMEOUT'` (`UNKNOWN`) rather than `'FAILED'`.
- **Final Implementation Files:**
  - `src/modules/billers/adapters/biller-adapter.interface.ts` (`BillerAdapter`)
  - `src/modules/billers/adapters/electroco.adapter.ts` (`ElectroCoAdapter` — v1 & v2 piasters + `timingSafeEqual` HMAC)
  - `src/modules/billers/adapters/aquaco.adapter.ts` (`AquaCoAdapter` — `fast-xml-parser` SOAP/XML)
  - `src/modules/billers/adapters/topupnet.adapter.ts` (`TopUpNetAdapter` — async `ACCEPTED` + HMAC webhook verification)
  - `src/modules/payments/ports/biller-gateway.port.ts` (`BILLER_GATEWAY`)
  - `src/modules/billers/biller-gateway.service.ts` (`BillerGatewayService`)
- **Execution Flow:** `PaymentOrchestrationService` calls `BILLER_GATEWAY.pay(req)` -> `BillerGatewayService` delegates to resolved `BillerAdapter` -> adapter translates request/response cleanly and normalizes outcome.
- **Benefits & Trade-Offs:** Isolates ElectroCo v2 breaking changes purely to `ElectroCoAdapter` and env config (`NFR-04`); adds one translation layer per provider.
- **Test Evidence:** `src/modules/billers/adapters/electroco.adapter.spec.ts`, `aquaco.adapter.spec.ts`, `topupnet.adapter.spec.ts`, `biller-gateway.service.spec.ts`, `test/stage4-billers.e2e-spec.ts`.

---

## 2. Factory Pattern (`Creational`)

- **Problem Solved:** Selecting the right adapter cleanly by biller code (`ELECTROCO`, `AQUACO`, `TOPUPNET`, or newly added billers) without conditional `new` instantiation or `switch` blocks in services (`Hard Case 8`, `NFR-04`).
- **Code Before Pattern:** Direct constructor/switch mapping inside callers requiring code edits across multiple services whenever a 4th biller was introduced.
- **AI Refactoring Prompt & Summary:** Prompted to create a NestJS-injectable `BillerAdapterFactory` holding a `Map<string, BillerAdapter>` populated at construction and extensible via `registerAdapter(...)`.
- **Critical Evaluation of AI Response:** Verified `getAdapter` normalizes case (`trim().toUpperCase()`) and throws `NotFoundException` on unknown codes rather than returning `undefined` cleanly; preserved dynamic `registerAdapter` for Hard Case 8 extensibility verification.
- **Final Implementation Files:**
  - `src/modules/billers/biller-adapter.factory.ts` (`BillerAdapterFactory`)
  - `src/modules/billers/billers.module.ts` (`BillersModule`)
- **Execution Flow:** `BillersModule` injects adapter instances -> `BillerGatewayService` calls `adapterFactory.getAdapter(billerCode)` -> returns matching `BillerAdapter`.
- **Benefits & Trade-Offs:** Zero `PaymentsModule` modifications when onboarding a new biller; catalog biller `code` must match adapter registration key.
- **Test Evidence:** `src/modules/billers/biller-adapter.factory.spec.ts` (including Hard Case 8 4th biller proof).

---

## 3. Strategy Pattern (`Behavioral`)

- **Problem Solved:** Dynamic decimal fee calculation across `FIXED`, `PERCENTAGE` (with minimum floor), and `TIERED` bracket schedules alongside `PROMOTION > SERVICE > BILLER > DEFAULT` runtime rule precedence (`US-16`, `US-24`).
- **Code Before Pattern:** Monolithic `calculateFee` method containing nested `if (rule.feeType === ...)` blocks mixed with date-window and scope-precedence filtering.
- **AI Refactoring Prompt & Summary:** Prompted to split each pricing formula into a pure `FeeStrategy` implementation (`FixedFeeStrategy`, `PercentageFeeStrategy`, `TieredFeeStrategy`) stored in a `ReadonlyMap<FeeType, FeeStrategy>` inside `FeeService`.
- **Critical Evaluation of AI Response:** Ensured all intermediate and final calculations use `Money` (`Prisma.Decimal` wrapper) with banker/decimal rounding instead of JS `number` floating-point math, and validated tier boundaries inclusively.
- **Final Implementation Files:**
  - `src/modules/fees/strategies/fee-strategy.ts` (`FeeStrategy`, `FixedFeeStrategy`, `PercentageFeeStrategy`, `TieredFeeStrategy`)
  - `src/modules/fees/fee.service.ts` (`FeeService`)
- **Execution Flow:** `FeeService` selects highest-precedence matching active rule -> resolves `this.strategies.get(selected.feeType)` -> invokes `strategy.calculate(amount, selected)`.
- **Benefits & Trade-Offs:** Adding a new fee calculation formula requires only adding a `FeeStrategy` implementation cleanly; assumes single winning rule per transaction.
- **Test Evidence:** `src/modules/fees/fee.service.spec.ts`.

---

## 4. State Pattern (`Behavioral`)

- **Problem Solved:** Enforcing the strict 8-state payment lifecycle (`INITIATED`, `FUNDS_HELD`, `SENT_TO_BILLER`, `COMPLETED`, `FAILED`, `UNKNOWN`, `REJECTED`, `REFUNDED`) and preventing illegal jumps like `FAILED -> COMPLETED` or `FAILED -> REFUNDED` (`Section 2.5`, `ADR-004`).
- **Code Before Pattern:** Plain `prisma.payment.update({ data: { status } })` calls allowing any arbitrary status overwrite if two handlers raced or misordered calls.
- **AI Refactoring Prompt & Summary:** Prompted to implement an explicit `PaymentStateMachine` transition guard throwing `InvalidPaymentStateTransitionException` cleanly on forbidden edges.
- **Critical Evaluation of AI Response:** Rejected initial Phase 1 draft transitioning `Failed -> Refunded`; corrected in `ADR-004` so `FAILED` releases held funds and stays `FAILED`, while only `COMPLETED -> REFUNDED` is permitted after Support approval. Also paired with PostgreSQL `SELECT ... FOR UPDATE` row locks inside `PaymentOrchestrationService` and `PaymentStatusRequeryService`.
- **Final Implementation Files:**
  - `src/modules/payments/domain/payment-state-machine.ts` (`PaymentStateMachine`, `InvalidPaymentStateTransitionException`)
  - `src/modules/payments/domain/payment-requery-policy.ts`
- **Execution Flow:** Transactional orchestrator calls `stateMachine.transition(current.status, targetStatus)` under `FOR UPDATE` before committing status update.
- **Benefits & Trade-Offs:** Prevents out-of-order callbacks or double-completions from corrupting wallet state; requires coordinating hold capture/release alongside transition calls.
- **Test Evidence:** `src/modules/payments/domain/payment-state-machine.spec.ts`, `payment-callback.service.spec.ts`, `payment-status-requery.service.spec.ts`.

---

## 5. Chain of Responsibility Pattern (`Behavioral`)

- **Problem Solved:** Evaluating ordered fraud and compliance rules (blocked-account check -> velocity threshold `>5 / 60s -> 10m block` -> single-payment & daily KYC verification limits) before locking wallet funds (`US-18`, `US-19`).
- **Code Before Pattern:** A single large conditional method mixing blocked status queries, velocity auto-blocking updates, and daily aggregate sum checks.
- **AI Refactoring Prompt & Summary:** Prompted to decompose each check into a `FraudHandler` extending `BaseFraudHandler` linked via `setNext(...)` inside `FraudCheckService`.
- **Critical Evaluation of AI Response:** Ensured failed checks return structured `{ allowed: false, reason }` and audit/block cleanly, while keeping the handler chain lightweight without unnecessary database round-trips when early checks fail (blocked account short-circuits before velocity & daily limit queries).
- **Final Implementation Files:**
  - `src/modules/fraud/handlers/fraud-handler.ts` (`FraudHandler`, `BaseFraudHandler`, `AccountBlockedHandler`, `VelocityCheckHandler`, `PaymentLimitsHandler`)
  - `src/modules/fraud/fraud-check.service.ts` (`FraudCheckService`)
- **Execution Flow:** `FraudCheckService.evaluate` loads policy & activity context -> runs head handler -> passes context down chain until denial or end.
- **Benefits & Trade-Offs:** Handlers can be reordered or extended modularly; velocity auto-block mutates user account status as a side effect.
- **Test Evidence:** `src/modules/fraud/fraud-check.service.spec.ts`.

---

## 6. Observer / Event-Driven Pub-Sub (`Behavioral`)

- **Problem Solved:** Decoupling SMS/Email/Push notifications and CSV/JSON reconciliation batch processing cleanly from payment execution (`US-22`, `NFR-03`, `Hard Case 5`).
- **Code Before Pattern:** Calling SMS/Push HTTP APIs inline inside `PaymentOrchestrationService`, which risked slow payment API latencies or failures when external notification providers timed out.
- **AI Refactoring Prompt & Summary:** Prompted to define `MessageBrokerPort` (`RabbitMqBrokerService` via `amqplib`) and standalone subscribers (`NotificationsConsumer`, `ReconciliationConsumer`) listening to `paylink.notifications.queue` & `paylink.reconciliation.queue`.
- **Critical Evaluation of AI Response:** Initial broker wrapper lacked AMQP connection/channel `'error'` & `'close'` listeners and automatic reconnect re-subscription; caught and fixed during Stage 5 live RabbitMQ restart testing (`rabbitmq.integration.spec.ts`), plus configured `paylink.events.dlx` dead-letter queues.
- **Final Implementation Files:**
  - `src/modules/messaging/messaging.types.ts` (`MessageBrokerPort`)
  - `src/modules/messaging/rabbitmq-broker.service.ts` (`RabbitMqBrokerService`)
  - `src/modules/notifications/notifications.consumer.ts` (`NotificationsConsumer`)
  - `src/modules/reconciliation/reconciliation.consumer.ts` (`ReconciliationConsumer`)
- **Execution Flow:** `RabbitMqBrokerService` binds durable topic queues on `OnModuleInit` -> delivers events to subscribed consumers -> processes manual `ack` / `nack(requeue=false -> DLQ)`.
- **Benefits & Trade-Offs:** Total fault isolation (`Hard Case 5`); introduces eventual consistency for notifications and reports.
- **Test Evidence:** `src/modules/messaging/rabbitmq-broker.service.spec.ts`, `rabbitmq.integration.spec.ts`, `notifications.controller.spec.ts`, `reconciliation.controller.spec.ts`.

---

## 7. Transactional Outbox + Idempotent Consumer (`Enterprise Pattern`)

- **Problem Solved:** Preventing lost domain events on crash before broker publish, preventing ghost events on DB rollback, and preventing duplicate side effects on at-least-once RabbitMQ replays (`ADR-006`).
- **Code Before Pattern:** Publishing directly after transaction commit without `outbox_events` or `consumed_events`, losing events if the process crashed right after commit and double-sending notifications on redelivery.
- **AI Refactoring Prompt & Summary:** Prompted to persist `OutboxEvent` rows inside financial transactions, poll/publish asynchronously with RabbitMQ Publisher Confirms (`OutboxRelayService`), and wrap consumers inside `IdempotentConsumerService.runIdempotently` backed by `consumed_events(consumer_name, event_id)`.
- **Critical Evaluation of AI Response:** Added atomic `notification.updateMany` retry lease claims in `NotificationsService.attemptSend` and `(event_id, channel)` uniqueness on `notifications`, plus cross-realm error text handling so `fetch` aborts during outages are recorded cleanly without crashing or rolling back payments.
- **Final Implementation Files:**
  - `prisma/schema.prisma` (`OutboxEvent`, `ConsumedEvent`)
  - `src/modules/messaging/outbox-relay.service.ts` (`OutboxRelayService`)
  - `src/modules/messaging/idempotent-consumer.service.ts` (`IdempotentConsumerService`)
  - `src/modules/payments/payment-orchestration.service.ts`, `refund.service.ts`, `reconciliation.service.ts`
- **Execution Flow:** Commit domain change + `OutboxEvent` -> relay publishes with confirms and sets `publishedAt` -> consumer inserts `ConsumedEvent` in TX before acting.
- **Benefits & Trade-Offs:** Guarantees at-least-once delivery with effectively-once consumer state; adds `outbox_events` / `consumed_events` tables and 5s relay polling overhead.
- **Test Evidence:** `src/modules/messaging/outbox-reliability.integration.spec.ts`, `outbox-relay.service.spec.ts`, `idempotent-consumer.service.spec.ts`.
