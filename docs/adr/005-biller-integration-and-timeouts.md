# ADR-005: Biller Integration Isolation, Timeout Policy, and Async Callbacks

- **Status:** Accepted (Stage 4 Implementation)
- **Date:** 2026-12-15
- **Context:** PayLink integrates heterogeneous billers (ElectroCo REST JSON v1/v2, AquaCo SOAP/XML, TopUpNet async REST + callbacks) and must support adding a new biller without changing business modules (`NFR-04`, Hard Case 8) while guaranteeing safe timeout and duplicate callback handling (`US-13`, `US-14`).

## Alternatives Considered

1. **Port + Adapter + Factory (`BILLER_GATEWAY` port, `BillerAdapter` interface, `BillerAdapterFactory`)**
   - `PaymentsModule` depends only on `BILLER_GATEWAY` (`BillerGatewayPort`).
   - `BillerIntegrationModule` implements `ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter` and resolves them via `BillerAdapterFactory`.
2. **Direct Protocol Logic Inside PaymentOrchestrationService**
   - `PaymentsModule` branches on biller codes to format JSON/XML/HMAC directly.

## Decision

Adopt **Option 1 (`BILLER_GATEWAY` + `BillerAdapter` + `BillerAdapterFactory`)**:
- `BillerAdapter` exposes `inquire`, `pay`, `queryStatus`, and optional `verifyCallback`.
- All ElectroCo v2 changes (snake_case fields, EGP <-> piasters integer conversion, HMAC-SHA256 request/response signing with `crypto.timingSafeEqual`) live strictly inside `ElectroCoAdapter` and its configuration.
- `10s` HTTP timeouts never mark payments `FAILED` or release held funds; payments transition `SENT_TO_BILLER -> UNKNOWN` and are re-queried after `1`, `5`, and `15` minutes (`3` max attempts) under PostgreSQL `FOR UPDATE` row locks.
- TopUpNet callbacks are authenticated via HMAC-SHA256 (`timingSafeEqual`) and deduplicated via `callback_events.event_key` + terminal-state guards.

## Trade-Offs

- **Pros:** Adding a 4th biller requires only a new `BillerAdapter`, factory registration, and catalog configuration (`NFR-04`); `PaymentsModule` stays decoupled from wire protocols and mock contracts.
- **Cons:** Adds an indirection layer (`BillerGatewayPort`) and requires verifying raw HTTP request bodies (`rawBody: true`) for callback HMAC checks.
