# PayLink Phase 2 – External Contracts: Assumptions & Open Questions

> **Important:** The official *"PayLink Year Work Project – Student Brief"* document is not stored in this repository; only the Phase 1 pack (`docs/requirements.md`, `docs/PayLink_Phase1.pdf`, and `docs/*.puml`) is present.
>
> Per team engineering policy, **no external contract details below are treated as final official contracts** until confirmed by the team or matched against the official Student Brief. Every proposed mock contract is explicitly documented in [docs/integrations/mock-biller-contracts.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/integrations/mock-biller-contracts.md) and labeled **MOCK CONTRACT (Approved for Stage 4 Mock Implementation; Awaiting Official Brief Confirmation)**.

---

## 1. ElectroCo API v1 and v2 (Section 2.4 & Section 6)

### Confirmed from Repository & Prompt
- Electricity bill payment via REST JSON API.
- Inquiry uses meter number.
- Payment confirmation normally occurs immediately (synchronous HTTP response).
- Timeout threshold is `10 seconds` (`docs/payment-state.puml`), triggering `Unknown` status and re-queries at `1`, `5`, and `15` minutes (`US-13`).
- ElectroCo API v2 introduces:
  1. Changed JSON field names.
  2. Monetary amounts represented in **piasters** instead of **EGP (pounds)** (`1 EGP = 100 piasters`).
  3. Every v2 request must be **signed**.
  4. All v2 changes must remain isolated to `ElectroCoAdapter` and its configuration.

### Open Questions (Missing from Repo Docs)
1. **Exact ElectroCo v1 and v2 endpoint paths & HTTP methods** (e.g., `/v1/bills/inquiry` vs `/v2/electricity/inquire`, `/v1/payments` vs `/v2/electricity/pay`, status query endpoint).
2. **Exact v1 -> v2 JSON field names** (e.g., `meterNumber` vs `meter_no`, `amount` vs `amount_piasters`, `transactionId` vs `tx_ref`).
3. **Exact signature specification for v2:**
   - Signature HTTP header name (e.g., `X-Signature` vs `X-Electro-Signature`) and timestamp/nonce header names.
   - Algorithm (`HMAC-SHA256` vs RSA/other) and digest encoding (`hex` vs `base64`).
   - Exact canonical string signed (e.g., `METHOD + PATH + TIMESTAMP + RAW_BODY` vs raw JSON body only).

### Proposed Mock Contract (Awaiting Team Approval)
- **v1:** `POST /v1/inquire` (`{ meterNumber }`), `POST /v1/pay` (`{ meterNumber, amount, reference }`), `GET /v1/status/:reference`.
- **v2:** `POST /v2/electricity/inquiry` (`{ meter_no }`), `POST /v2/electricity/charge` (`{ meter_no, amount_piasters, client_ref }`), `GET /v2/electricity/transactions/:client_ref`.
- **v2 Signature (Proposed):** `X-Timestamp` (Unix ms) + `X-Signature` = `HMAC-SHA256(secret, "${timestamp}.${method}.${path}.${rawBody}")` hex-encoded.

---

## 2. AquaCo SOAP/XML Contract (Section 6)

### Confirmed from Repository & Prompt
- Water bill payment using SOAP-style XML over HTTP.
- Different field names and error codes compared to ElectroCo.
- Slower response profile.
- Rejects payments whose amount is above the bill amount (Hard Case 3: refusal returns an error code, payment becomes `Failed`, held funds are released, customer notified with clear reason).

### Open Questions (Missing from Repo Docs)
1. **Exact SOAP envelope namespace, SOAPAction header, and endpoint path.**
2. **Exact XML element names** for bill inquiry, payment submission, and status check.
3. **Exact AquaCo error codes** (e.g., invalid account, overpayment, biller unavailable, already paid) and mapping to normalized PayLink failure codes.

### Proposed Mock Contract (Awaiting Team Approval)
- `POST /soap/water` (`Content-Type: text/xml; charset=utf-8`), actions `InquireWaterBill`, `PayWaterBill`, `GetWaterPaymentStatus`.
- Refusal `<ErrorCode>` values proposed: `AQUA_ERR_OVERPAYMENT` (amount > bill amount), `AQUA_ERR_NOT_FOUND`, `AQUA_ERR_ALREADY_PAID`, `AQUA_ERR_UNAVAILABLE`.

---

## 3. TopUpNet Asynchronous REST & Callback Contract (Section 6 & US-14)

### Confirmed from Repository & Prompt
- Mobile top-up via REST JSON API.
- Asynchronous payment confirmation: initial payment call returns `accepted`.
- Later sends an asynchronous HTTP callback to PayLink with success or failure.
- Must support duplicate callback protection (Hard Case 6 / `US-14` / `callback_events.event_key`).

### Open Questions (Missing from Repo Docs)
1. **Exact initial request/response schema** (e.g., `phoneNumber` / `subscriberNo`, `carrier`/`package`, returned `providerReference` / `status: "ACCEPTED"`).
2. **Exact callback payload fields** (e.g., `eventId`, `providerReference`, `paymentReference`, `status`, `reason`, `timestamp`).
3. **Callback authentication / verification mechanism** (HMAC signature header vs shared bearer secret).

### Proposed Mock Contract (Awaiting Team Approval)
- `POST /api/topup` -> `202 Accepted` `{ providerRef, status: "ACCEPTED" }`.
- Mock server schedules callback to `PAYLINK_CALLBACK_URL` (`POST /api/v1/callbacks/topupnet`) with `{ eventId, providerRef, referenceNo, status: "SUCCESS" | "FAILED", reason? }`, signed with `X-TopUpNet-Signature` (`HMAC-SHA256` over raw body).

---

## 4. Fee Schedules and Verification Limits (Section 2.6 & US-16 / US-18)

### Confirmed from Repository & Prompt
- Supported fee types: **Fixed**, **Percentage**, **Tiered**, and **Promotional** (with `start_date` / `end_date` and `is_active`, configurable at runtime without redeploy per `US-24`).
- Agent commission: **40% of the service fee** credited to agent wallet only when payment reaches `Completed` (`US-17`).
- Verification levels: `BASIC` and `VERIFIED` (`US-01`, `US-02`), enforcing single-payment and daily limits (`US-18`).
- Velocity rule: `> 5` payment attempts within `60 seconds` -> block account for `10 minutes` (`US-19`).

### Open Questions (Missing from Repo Docs)
1. **Exact default fee numbers** per biller/service (fixed amounts, percentage rates, minimum fees, tier brackets, and promotional rule details).
2. **Exact single-payment and daily limit amounts** (in EGP) for `BASIC` vs `VERIFIED` accounts, and default service `min_amount` / `max_amount`.
3. **Rule precedence when multiple rules match:** e.g., active Promotion overrides Service rule, which overrides Biller rule, which overrides Default rule (needs team confirmation).

### Proposed Seed Defaults (Awaiting Team Approval)
- `BASIC`: `min_payment = 5.00`, `max_payment = 1000.00`, `daily_limit = 2000.00` EGP.
- `VERIFIED`: `min_payment = 5.00`, `max_payment = 10000.00`, `daily_limit = 25000.00` EGP.
- Precedence: Active `PROMOTION` > `SERVICE` > `BILLER` > `DEFAULT`.

---

## 5. Settlement File Format (Reconciliation / US-26 & Hard Case 7)

### Confirmed from Repository & Prompt
- Biller provides a daily settlement file (`SettlementFiles` -> `SettlementRecords` -> `ReconciliationReports`).
- Must detect discrepancies (e.g., settlement file lists a payment as settled/success while PayLink considers it `Failed` — Hard Case 7).

### Open Questions (Missing from Repo Docs)
1. **File format:** CSV vs JSON (or both).
2. **Exact field/column names** (e.g., `external_reference`, `payment_reference`, `amount`, `currency`, `status`, `settled_at`).
3. **Ingestion mechanism:** File upload endpoint (multipart/JSON) and/or directory/broker polling.

### Proposed Format (Awaiting Team Approval)
- Support **CSV** (and optional JSON array) via `POST /api/v1/reconciliation/settlements` with columns: `external_reference,payment_reference,amount,status,settled_at`.

---

## 6. Refund Policy & Agent Commission Clawback (US-17 & US-27)

### Confirmed from Repository
- Refunds apply to `COMPLETED` payments, require Support approval, transition `COMPLETED -> REFUNDED`, and credit the customer wallet via `REFUND_CREDIT` ledger entries (`ADR-004`).
- Agent commission is `40%` of the service fee credited on `COMPLETED` only (`US-17`).

### Open Questions (Missing from Repo Docs)
1. **Full vs. Partial Refunds:** Does a `COMPLETED` payment allow partial refunds, or only a single full refund of `payment.total` (or `payment.amount` excluding service fee)?
2. **Commission Clawback on Refund:** If a `COMPLETED` payment with an agent commission is later refunded, should `Commission.status` remain `CREDITED` or be `REVERSED`?

### Proposed Default Policy (Awaiting Team Approval)
- **Full refund only** per payment (`amount = payment.total`), enforced by allowing at most one `PENDING`, `APPROVED`, or `PROCESSED` `RefundRequest` per `payment_id` (while retaining `refund_requests.amount` for explicit auditing and future extensibility).
- **Commission status:** `CommissionStatus` supports `CREDITED | REVERSED`; default Phase 2 behavior keeps `CREDITED` unless clawback is requested by the team.
