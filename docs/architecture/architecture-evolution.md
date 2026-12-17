# PayLink Architecture Evolution

## 1. Current Architectural Classification

PayLink is an **Event-Driven Modular Monolith** built on NestJS 12, TypeScript 6, PostgreSQL 17 (Prisma 6.19), and RabbitMQ (`amqplib`).
**It is not microservices:** all eight bounded business modules run within a single NestJS deployable process and share a single PostgreSQL database with logical table ownership (`ADR-001`, `ADR-003`), while asynchronous Notification delivery and Settlement Reconciliation communicate cleanly across **Transactional Outbox + RabbitMQ** boundaries (`ADR-006`).

---

## 2. Evolutionary Stages

### Stage A — Phase 1 DevOps Foundation
- **Shape:** Minimal NestJS application (`AppModule`, `AppController`) + containerized PostgreSQL 17 (`docker-compose.yml`), Jest ESM unit/e2e harness, and GitHub Actions CI.
- **Limitations:** No domain boundaries, financial accounting, external adapters, or async event infrastructure.

### Stage B — Stages 2–4: ACID Modular Monolith & Biller Isolation
- **Added Core Modules:** `Accounts` (wallets + `Decimal` ledger), `Catalog`, `Fees` (Strategy + Agent commissions), `Fraud` (Chain of Responsibility), `Payments` (8-state machine + idempotency + Support refunds), and `Billers` (`BILLER_GATEWAY` Port + Adapter/Factory isolating ElectroCo v1/v2, AquaCo SOAP/XML, and TopUpNet async callbacks).
- **Key Architectural Invariant:** Financial integrity (`HOLD_RESERVE -> CHARGE_CAPTURE / HOLD_RELEASE / REFUND_CREDIT`) commits in single PostgreSQL transactions (`SELECT ... FOR UPDATE`), eliminating distributed transaction risk.

### Stage C — Stage 5: Asynchronous Outbox, RabbitMQ & Reconciliation Evolution
- **Added Decoupled Capabilities:** `MessagingModule` (`OutboxRelayService`, `RabbitMqBrokerService`, `IdempotentConsumerService`), `NotificationsModule` (SMS/Email/Push templates + provider retry backoff -> `UNDELIVERED`), and `ReconciliationModule` (CSV/JSON ingestion + discrepancy reporting).
- **Key Architectural Benefit:** SMS outages, notification retries, and reconciliation batch ingestion cannot roll back or add synchronous latency to payment transactions.

```mermaid
flowchart LR
    Client["Mobile / Web / Agent Clients"] -->|"HTTPS REST + Idempotency-Key"| API["NestJS Modular Monolith API"]
    Billers["Mock Billers (ElectroCo v1/v2, AquaCo SOAP, TopUpNet)"] -->|"Signed Webhook Callback"| API

    subgraph Monolith ["PayLink Modular Monolith Process"]
        direction TB
        Payments["Payments Module (State Machine + Orchestration)"] -->|"Sync DI"| Accounts["Accounts & Wallet Module (Ledger + FOR UPDATE)"]
        Payments -->|"Sync DI"| Fraud["Fraud Chain"]
        Payments -->|"Sync DI"| Fees["Fees & Commissions"]
        Payments -->|"Sync DI"| Catalog["Biller Catalog"]
        Payments -->|"BILLER_GATEWAY Port"| Adapters["Biller Adapters (Factory + Adapter)"]
        Relay["OutboxRelayService (@Cron 5s)"] -->|"Publisher Confirms"| Broker["RabbitMqBrokerService"]
        Broker -->|"Subscribe"| Notif["Notifications Consumer + Retry Cron"]
        Broker -->|"Subscribe"| Recon["Reconciliation Consumer"]
    end

    Accounts -->|"ACID TX + outbox_events"| PG[("PostgreSQL 17")]
    Payments -->|"ACID TX + callback_events"| PG
    Notif -->|"consumed_events + notifications"| PG
    Recon -->|"consumed_events + reports (read-only on payments/wallets)"| PG
    Relay -->|"Poll published_at IS NULL"| PG
    Broker <-->|"AMQP (paylink.events + DLX)"| RMQ[("RabbitMQ")]
```

---

## 3. Module Responsibilities and Dependencies

| Module | Owned Tables (Logical Ownership) | Dependencies | Communication Style |
| --- | --- | --- | --- |
| **`Auth & Audit`** (`src/common/`) | `audit_logs`, auth guards | `PrismaModule` | Synchronous NestJS Global |
| **`Accounts`** (`src/modules/accounts/`) | `users`, `wallets`, `wallet_topups`, `ledger_entries` | `AuditModule`, `PrismaModule` | Sync facade (`WalletService`, `AccountsService`) |
| **`Catalog`** (`src/modules/catalog/`) | `billers`, `biller_services`, `biller_input_fields` | `AuditModule`, `PrismaModule` | Sync facade (`CatalogService`) |
| **`Fees`** (`src/modules/fees/`) | `fee_rules`, `commissions` | `AccountsModule` (`WalletService`), `CatalogModule` | Sync facade (`FeeService`, `CommissionService`) |
| **`Fraud`** (`src/modules/fraud/`) | `payment_policies` | `AccountsModule`, `AuditModule`, `PrismaModule` | Sync Chain (`FraudCheckService`) |
| **`Billers`** (`src/modules/billers/`) | *Stateless integration layer* | `ConfigService` (isolated from domain tables) | `BILLER_GATEWAY` port -> HTTP/XML adapters |
| **`Payments`** (`src/modules/payments/`) | `bill_inquiries`, `payments`, `payment_holds`, `refund_requests`, `callback_events`, writes `outbox_events` | `Accounts`, `Catalog`, `Fees`, `Fraud`, `BILLER_GATEWAY` | Sync orchestration + Outbox event emission |
| **`Messaging`** (`src/modules/messaging/`) | `outbox_events`, `consumed_events` | `PrismaModule`, `amqplib` | Async RabbitMQ topic/DLX + poll relay |
| **`Notifications`** (`src/modules/notifications/`) | `notifications` (reads `users` safely via TX) | `MessagingModule`, external SMS/Email/Push webhooks | Async queue consumer + retry cron |
| **`Reconciliation`** (`src/modules/reconciliation/`) | `settlement_files`, `settlement_records`, `reconciliation_reports` | `MessagingModule`, read-only lookups on `payments`/`billers` | Async `settlement.uploaded` consumer + HTTP APIs |

---

## 4. Key Runtime Flows

### 4.1 Synchronous Payment & Outbox Emission
1. Request hits `PaymentsController` -> `JwtAuthGuard` + `RolesGuard` -> `ValidationPipe`.
2. `PaymentOrchestrationService` checks idempotency (`userId + idempotencyKey`), catalog bounds, fee calculation, and `FraudCheckService` chain.
3. DB transaction #1 creates `Payment` (`INITIATED`), holds wallet funds via `SELECT ... FOR UPDATE` (`HOLD_RESERVE`), and advances to `SENT_TO_BILLER` (or `REJECTED` on fraud/balance failure).
4. External call executes **outside** any DB lock via `BILLER_GATEWAY`.
5. DB transaction #2 locks the payment `FOR UPDATE`, applies `PaymentStateMachine` (`COMPLETED` / `FAILED` / `UNKNOWN` / `SENT_TO_BILLER` for async TopUpNet), captures/releases wallet hold, awards agent commission (`40%`), and atomically inserts `outbox_events`.

### 4.2 Asynchronous Notification & Reconciliation Flow
```mermaid
sequenceDiagram
    participant Pay as Payments / Recon API
    participant DB as PostgreSQL (outbox_events)
    participant Relay as OutboxRelayService
    participant RMQ as RabbitMQ (paylink.events)
    participant Cons as Consumer (Notifications / Recon)

    Pay->>DB: Commit Business State + OutboxEvent (1 TX)
    Relay->>DB: Select unpublished OutboxEvents
    Relay->>RMQ: Publish persistent message + Confirm
    Relay->>DB: Set published_at = NOW()
    RMQ-->>Cons: Deliver event from durable queue
    Cons->>DB: Insert ConsumedEvent(consumer, eventId)
    alt Valid event (first time)
        Cons->>DB: Persist Notification(PENDING) or ReconciliationReport
        Cons-->>RMQ: channel.ack(msg)
    else Duplicate eventId (P2002)
        Cons-->>RMQ: channel.ack(msg) (no-op)
    else Poison payload / unrecoverable
        Cons-->>RMQ: channel.nack(msg, false, false) -> DLQ
    end
```

---

## 5. Trade-Offs and Future Extraction Candidates

- **Current Trade-Offs:**
  - Single-process shared CPU/memory footprint (if heavy notification retry spikes or huge CSV files run concurrently on API instances, they share the Node event loop unless run in worker mode).
  - Logical DB table boundaries require developer discipline rather than physical network isolation.
- **Natural Future Microservice / Worker Extractions (No Core Rewrite Needed):**
  1. **`NotificationsWorker` & `ReconciliationWorker`:** Because both already consume from durable RabbitMQ queues (`paylink.notifications.queue`, `paylink.reconciliation.queue`) and own dedicated tables, extracting them into standalone NestJS worker containers (as mapped in `docs/deployment/oracle-cloud-deployment-plan.md`) requires only separate Compose entrypoints pointing to RabbitMQ and PostgreSQL.
  2. **`BillerGatewayService`:** Already isolated behind `BILLER_GATEWAY`, allowing extraction into a dedicated external connector service behind gRPC/HTTP if compliance/PCI segmentation demands it later.
