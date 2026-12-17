# ADR-004: Payment Lifecycle State Machine and Refund Resolution

- **Status:** Approved
- **Date:** 2026-12-15
- **Context:** Phase 1 diagrams showed a discrepancy: `docs/payment-state.puml` and `docs/refund-sequence.puml` transitioned `Failed -> Refunded` upon releasing held funds, whereas `docs/requirements.md` (`US-27`) specifies customer refund requests for `Completed` payments requiring Support approval.

## Alternatives Considered

1. **Distinguish Automatic Hold Release (`Failed`) from Support-Approved Refund (`Completed -> Refunded`)**
   - `Failed` payments automatically release held funds back to the customer's available balance and remain terminal in `Failed`.
   - `Completed` payments may receive a customer `RefundRequest`; once Support approves and the refund executes, the payment transitions `Completed -> Refunded`.
2. **Keep `Failed -> Refunded` Only**
   - Contradicts `US-27` (refunds for completed payments) and conflates uncaptured hold release with post-settlement refund.

## Decision

Adopt **Option 1**:
- Allowed states: `INITIATED`, `FUNDS_HELD`, `SENT_TO_BILLER`, `COMPLETED`, `FAILED`, `UNKNOWN`, `REJECTED`, `REFUNDED`.
- `FAILED` automatically releases any active `PaymentHold` (`HELD -> RELEASED`) via a `HOLD_RELEASE` ledger entry and remains in `FAILED`.
- Only `COMPLETED` payments can receive a `RefundRequest` (`US-27`). After Support approval, refund processing executes inside a database transaction (preventing duplicate refunds via status + unique/lock checks), records a `REFUND_CREDIT` ledger entry, updates `RefundRequest` to `PROCESSED`, transitions `Payment` from `COMPLETED` to `REFUNDED`, and emits `payment.refunded`.
- Updated [docs/payment-state.puml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/payment-state.puml) and [docs/refund-sequence.puml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/refund-sequence.puml) to reflect this resolution.

## Trade-Offs

- **Pros:** Eliminates ambiguity between hold release (never settled) and post-completion refund (`US-27`); preserves clean financial semantics in ledger entries (`HOLD_RELEASE` vs `REFUND_CREDIT`).
- **Cons:** Requires updating Phase 1 UML artifacts (completed) and handling duplicate refund protection explicitly at the transaction boundary.
