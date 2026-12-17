# ADR-002: Inter-Module Communication Strategy

- **Status:** Proposed (Approved in Principle by Team Lead in Stage 1 Review)
- **Date:** 2026-12-15
- **Context:** Core payment execution (`Fraud -> Fee -> Hold -> Biller -> Capture/Release`) needs immediate deterministic orchestration, while Notifications (`US-22`, `US-23`, Hard Case 5) and Reconciliation (`US-26`, Hard Case 7) must not block or fail a payment when external providers fail.

## Alternatives Considered

1. **Hybrid: Synchronous Module Facades + RabbitMQ with Transactional Outbox**
   - Synchronous calls via exported NestJS module interfaces for inline validation/holds; RabbitMQ + `outbox_events` table for payment outcome events (`payment.completed`, `payment.failed`, `payment.unknown`, `payment.refunded`).
2. **Pure Synchronous Service Calls Everywhere**
   - Payment orchestrator directly awaits SMS/push/email delivery and reconciliation hooks.
3. **Pure Event Choreography Everywhere**
   - Every step (fraud, fee, hold, biller call) communicates only via message queues.

## Decision

Use a **Hybrid Communication Model**: synchronous NestJS DI public interfaces for transactional core steps and **RabbitMQ + Transactional Outbox** for Notifications and Reconciliation.

## Trade-Offs

- **Pros:** Guarantees at-least-once event publishing via the DB outbox; isolates payment completion from SMS/email outages; supports idempotent consumer handling and retry queues; avoids unnecessary latency/complexity on synchronous HTTP payment responses.
- **Cons:** Introduces eventual consistency for notification delivery and reconciliation views, plus RabbitMQ operational dependency in Docker Compose.
