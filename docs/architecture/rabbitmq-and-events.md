# PayLink Stage 5 – RabbitMQ Topology, Outbox Pattern & Event Schemas

## 1. Architecture Summary

PayLink decouples **Notifications** and **Reconciliation** from transactional **Payment** and **Refund** execution using the **Transactional Outbox** pattern backed by PostgreSQL (`outbox_events` + `consumed_events`) and **RabbitMQ** (`paylink.events` topic exchange + Dead Letter Exchanges/Queues).

1. **Atomic Write:** `PaymentOrchestrationService`, `RefundService`, and `ReconciliationService` write business state changes *and* an `OutboxEvent` row inside the **same** PostgreSQL ACID transaction.
2. **Reliable Outbox Relay:** `OutboxRelayService` polls unpublished `outbox_events`, publishes persistent JSON messages to `paylink.events` via RabbitMQ **Publisher Confirms**, and marks `published_at`. If RabbitMQ is unavailable, financial transactions are already safely committed and `outbox_events` retains messages (`retry_count`, `last_error`) for retry.
3. **Idempotent Consumers & DLQ:** Consumers (`NotificationsConsumer` and `ReconciliationWorkerService`) record `(consumer_name, event_id)` in `consumed_events` inside a PostgreSQL transaction before processing side effects. Poison/malformed or retry-exhausted broker messages are rejected with `requeue = false` (`nack(msg, false, false)`), routing them automatically to `paylink.events.dlx` and the respective Dead Letter Queue (DLQ).

---

## 2. RabbitMQ Exchange & Queue Topology

| Component | Type / Spec | Durable | Routing Keys / Bindings | DLX / Notes |
| --- | --- | --- | --- | --- |
| **`paylink.events`** | `topic` exchange | Yes | Receives all domain events by `eventType` | Primary application event bus |
| **`paylink.events.dlx`** | `direct` exchange | Yes | `notifications.dlq`, `reconciliation.dlq` | Dead Letter Exchange |
| **`paylink.notifications.queue`** | Classic queue | Yes | `payment.completed`, `payment.failed`, `payment.unknown`, `payment.refunded` | `x-dead-letter-exchange: paylink.events.dlx`, `x-dead-letter-routing-key: notifications.dlq` |
| **`paylink.notifications.dlq`** | Classic queue | Yes | Bound to `paylink.events.dlx` (`notifications.dlq`) | Holds failed/poison notification events for inspection/replay |
| **`paylink.reconciliation.queue`** | Classic queue | Yes | `settlement.uploaded` | `x-dead-letter-exchange: paylink.events.dlx`, `x-dead-letter-routing-key: reconciliation.dlq` |
| **`paylink.reconciliation.dlq`** | Classic queue | Yes | Bound to `paylink.events.dlx` (`reconciliation.dlq`) | Holds failed settlement batch events |

**Environment Variables:**
- `RABBITMQ_ENABLED` (`false` in isolated unit/localhost tests using in-process broker relay; `true` when connecting to RabbitMQ AMQP broker)
- `RABBITMQ_URL` (e.g., `amqp://guest:guest@localhost:5672`)
- `RABBITMQ_PREFETCH` (default `10`)

---

## 3. Domain Event Schemas (`PayLinkDomainEvent`)

Every message published onto `paylink.events` uses this JSON envelope (`contentType: application/json`, `deliveryMode: 2` persistent, `messageId: eventId`):

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440000",
  "eventType": "payment.completed",
  "aggregateId": "101",
  "occurredAt": "2026-12-15T12:00:00.000Z",
  "payload": {}
}
```

### 3.1 `payment.completed` / `payment.failed` / `payment.unknown`
```json
{
  "paymentId": "101",
  "referenceNo": "PAY-...",
  "userId": "5",
  "status": "COMPLETED",
  "amount": "125.50",
  "fee": "2.50",
  "total": "128.00",
  "failureReason": null
}
```

### 3.2 `payment.refunded`
```json
{
  "paymentId": "101",
  "referenceNo": "PAY-...",
  "refundId": "12",
  "userId": "5",
  "amount": "128.00"
}
```

### 3.3 `settlement.uploaded`
```json
{
  "settlementId": "14",
  "billerId": "2",
  "billerCode": "AQUACO",
  "fileName": "aquaco-2026-12-15.csv",
  "fileFormat": "CSV",
  "actorUserId": "1"
}
```

---

## 4. Delivery Semantics & Idempotent Consumer Guarantees

PayLink provides **at-least-once delivery** from PostgreSQL (`outbox_events`) to RabbitMQ (`paylink.events`) paired with **idempotent consumers** (`consumed_events` + domain uniqueness constraints) to yield effectively-once side effects:

| Failure / Concurrency Scenario | System Behavior | Why Duplicates / Data Loss Cannot Occur |
| --- | --- | --- |
| **App crashes before relay publishes** | Originating `Payment` and `OutboxEvent` (`published_at = NULL`) already committed atomically. | Restarting `OutboxRelayService` polls `published_at IS NULL` and publishes reliably. |
| **RabbitMQ unavailable during publish** | Relay catches error, increments `retry_count`, keeps `published_at = NULL`. | Financial state is unaffected; `OutboxRelayService` publishes once RabbitMQ recovers. |
| **Relay crashes *after* publish, *before* DB `published_at` update** | Next relay cycle re-publishes the same `eventId` (at-least-once). | Consumer inserts `(consumer_name, event_id)` in `consumed_events` + `notifications(event_id, channel)` unique constraint inside TX -> duplicates ignored. |
| **Two concurrent relay workers publish the same `OutboxEvent`** | Both may deliver the message to RabbitMQ if polling concurrently. | `outboxEvent.updateMany({ where: { id, publishedAt: null } })` + `IdempotentConsumerService` deduplication ensures exactly one `Notification` batch and one `ReconciliationReport`. |
| **Worker crashes mid-notification send** | `consumed_events` and `Notification(status = PENDING)` already committed in TX before HTTP provider call. | `NotificationRetryService` cron claims `PENDING`/`RETRYING` rows via atomic `updateMany` lease and completes delivery on restart. |
| **Malformed payload or exhausted consumer failure** | `RabbitMqBrokerService` executes `channel.nack(msg, false, false)`. | Message routes via `paylink.events.dlx` into `paylink.notifications.dlq` / `paylink.reconciliation.dlq`. |
