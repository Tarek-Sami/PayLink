# ADR-003: Data Ownership and Financial Accounting Model

- **Status:** Proposed (Approved in Principle by Team Lead in Stage 1 Review)
- **Date:** 2026-12-15
- **Context:** PayLink handles real-time wallet balances, holds, charges, refunds, and commissions (`US-05`, `NFR-01`) across multiple modules. Direct cross-module table updates risk bypassing invariants and causing negative balances or double charges.

## Alternatives Considered

1. **Shared PostgreSQL Database with Logical Module Ownership + Ledger-Based Accounting (`Prisma.Decimal`)**
   - Each module owns a defined subset of Prisma models/tables and exposes operations through its public NestJS service interface; all balance changes append immutable `ledger_entries` within DB transactions.
2. **Database-per-Module (Physical Split)**
   - Separate PostgreSQL databases/schemas with API/event sync for every cross-module read.
3. **Mutable Balance Columns Without Ledger**
   - Directly incrementing/decrementing balance columns without ledger auditability.

## Decision

Use a **Shared PostgreSQL 17 Database with Strict Logical Table Ownership per Module** and a **Ledger-Based Financial Model** (`Prisma.Decimal`, `SELECT ... FOR UPDATE` row locking, DB `CHECK` constraints, and immutable `ledger_entries`).

## Trade-Offs

- **Pros:** Enforces `US-05` and `NFR-01` atomically in a single PostgreSQL transaction (holds, captures, releases, refunds, commissions, and audit logs cannot diverge); supports foreign key integrity and fast reporting queries.
- **Cons:** Modules share one database server and must enforce table-ownership discipline at the application/review level rather than via network isolation.
