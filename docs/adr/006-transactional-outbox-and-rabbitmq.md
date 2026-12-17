# ADR-006: Transactional Outbox, RabbitMQ Topology, and Idempotent Consumers

- **Status:** Accepted (Stage 5 Implementation & Broker Verification)
- **Date:** 2026-12-15
- **Context:** PayLink must publish domain events (`payment.completed`, `payment.failed`, `payment.unknown`, `payment.refunded`, `settlement.uploaded`) reliably to decouple Notification dispatch and Reconciliation batch processing from financial transactions (`ADR-002`, `NFR-03`), without losing events on crashes or duplicating notifications on broker redeliveries.

## Alternatives Considered

1. **PostgreSQL Transactional Outbox + RabbitMQ (`topic` + `DLX`) + DB Idempotent Consumer (`consumed_events`)**
   - Write domain state and `outbox_events` atomically in one PostgreSQL transaction; relay asynchronously via `OutboxRelayService` using `amqplib` Publisher Confirms; deduplicate consumer side effects via `(consumer_name, event_id)` uniqueness.
2. **Direct In-Transaction Broker Publish Without Outbox**
   - Publish to RabbitMQ inside application code immediately before or after commit without persisting an `outbox_events` table.
   - Rejected: if the broker call succeeds and DB rolls back, downstream consumers observe phantom events; if the app crashes after DB commit and before publish, notifications and reconciliation batches are silently lost.
3. **In-Memory Event Emitter Only (`@nestjs/event-emitter`)**
   - Process-local asynchronous hooks with no persistence or DLQ.
   - Rejected: cannot survive process crashes, lacks persistent dead-letter inspection, and cannot scale out to separate worker containers.

## Decision

Adopt **Option 1**:
- **Topic & Dead Letter Topology:** Durable topic exchange `paylink.events` routing to durable `paylink.notifications.queue` and `paylink.reconciliation.queue`, each wired to `paylink.events.dlx` (`direct`) -> `paylink.notifications.dlq` / `paylink.reconciliation.dlq`.
- **At-Least-Once Relay:** `OutboxRelayService` publishes persistent messages (`deliveryMode: 2`) awaiting broker Publisher Confirms (`createConfirmChannel()`), retrying on broker outage while keeping `published_at = NULL`.
- **Effectively-Once Consumer Semantics:** `IdempotentConsumerService` records `(consumer_name, event_id)` in `consumed_events` inside the consumer DB transaction before executing side effects (`Notification` / `ReconciliationReport`), safely ignoring replays and `P2002` races.

## Trade-Offs

- **Pros:** Eliminates dual-write anomalies; survives broker restarts and application crashes; routes poison messages cleanly to DLQs via `nack(msg, false, false)`; keeps tests fast when `RABBITMQ_ENABLED=false` while preserving full AMQP verification in `docker-compose.test.yml`.
- **Cons:** Introduces `outbox_events` / `consumed_events` table growth requiring periodic archival/cleanup and slight eventual-consistency lag (bounded by relay poll interval `5s` or explicit flush).
