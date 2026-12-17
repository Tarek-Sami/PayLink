# ADR-001: Modular Monolith Architecture Style

- **Status:** Proposed (Approved in Principle by Team Lead in Stage 1 Review)
- **Date:** 2026-12-15
- **Context:** PayLink requires strong ACID financial guarantees across wallets, ledger entries, holds, payments, fraud checks, and idempotency (`NFR-01`), while maintaining clean module boundaries (`NFR-04` modifiability) and async isolation for notifications and reconciliation (`NFR-03`).

## Alternatives Considered

1. **Modular Monolith (NestJS bounded modules + Broker/Outbox for async domains)**
   - Single deployable NestJS API backed by PostgreSQL, with strict module boundaries and RabbitMQ + Transactional Outbox for Notifications and Reconciliation.
2. **Microservices from Day 1**
   - Separate services and databases for Accounts, Catalog, Payments, Billers, Fees, Fraud, Notifications, and Reconciliation.
3. **Unstructured Layered Monolith**
   - Shared services and controllers directly accessing all repositories/tables without domain boundaries.

## Decision

Adopt a **Modular Monolith** with explicit NestJS module public interfaces, supplemented by **RabbitMQ + Transactional Outbox** for asynchronous Notifications and Reconciliation.

## Trade-Offs

- **Pros:** ACID database transactions across wallet holds, ledger writes, and payment state transitions; zero distributed Saga/2PC complexity for financial correctness; low operational overhead in Docker Compose and CI; clean path to extract Notification/Reconciliation workers later.
- **Cons:** Requires strict discipline (enforced via NestJS module exports and code reviews) to prevent cross-module direct database access; single API process shares compute resources unless async workers are split out.
