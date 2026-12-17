# PayLink Phase 2 – Mock Biller Integration Contracts

> **CRITICAL NOTICE — MOCK CONTRACTS ONLY:**
> All endpoints, field names, XML schemas, HMAC signature formats, and error codes in this document are **MOCK CONTRACTS** created for Stage 4 development and automated testing because the official *"PayLink Year Work Project – Student Brief"* external API specs were not present in the repository.
> **They are NOT official provider specifications** and are isolated behind `BillerAdapter` implementations (`src/modules/billers/adapters/`) so official provider contracts can replace them without changing business modules.

---

## 1. Common Integration & Timeout Policy (Confirmed Requirements)

- **Request Timeout:** `10 seconds` (`10000 ms`, configurable via `BILLER_TIMEOUT_MS` for tests).
- **Timeout Handling (`US-13`):** A request timeout NEVER marks a payment `FAILED` and NEVER releases held wallet funds. The payment transitions `SENT_TO_BILLER -> UNKNOWN` with `PaymentHold` remaining `HELD`.
- **Status Re-Queries (`US-13`):** Scheduled status re-queries run up to `3` times at **`1`, `5`, and `15` minutes**. Repeated re-queries or terminal callbacks are idempotent and cannot duplicate ledger entries or payment completion.

---

## 2. ElectroCo (Electricity Bills – REST JSON, v1 & v2) – MOCK CONTRACT

### Confirmed Rules
- REST JSON API, inquiry via `meterNumber`, normally immediate synchronous confirmation.
- **API v2 Change (Section 2.4):** Field names change, monetary amounts use **piasters** (`1 EGP = 100 piasters`) instead of EGP pounds, and every v2 request is **HMAC-SHA256 signed**.

### 2.1 ElectroCo API v1 (MOCK CONTRACT)

| Operation | Method & Path | Mock Request | Mock Success Response |
| --- | --- | --- | --- |
| **Inquiry** | `POST /v1/inquire` | `{ "meterNumber": "12345678" }` | `200`: `{ "meterNumber": "12345678", "amount": 125.50, "currency": "EGP", "inquiryRef": "ELC1-INQ-001" }` |
| **Pay** | `POST /v1/pay` | `{ "meterNumber": "12345678", "amount": 125.50, "reference": "PAY-123" }` | `200`: `{ "status": "PAID", "transactionId": "ELC1-TX-001", "amount": 125.50 }` |
| **Status** | `GET /v1/status/:reference` | — | `200`: `{ "reference": "PAY-123", "status": "PAID" \| "FAILED" \| "PENDING", "transactionId": "ELC1-TX-001" }` |

### 2.2 ElectroCo API v2 (MOCK CONTRACT)

- **Signature Algorithm (MOCK):**
  - Headers: `X-Timestamp` (Unix epoch ms string) and `X-Signature` (lowercase hex).
  - Canonical String: `"${timestamp}.${METHOD}.${PATH}.${rawBody}"` (where `PATH` is the URL pathname e.g. `/v2/electricity/charge`, and `rawBody` is `""` for `GET`).
  - `X-Signature = HMAC_SHA256(ELECTROCO_V2_SECRET, canonicalString)`.
  - Verified using **constant-time comparison** (`crypto.timingSafeEqual`).
  - Response may also include `X-Response-Timestamp` & `X-Response-Signature` verified by `ElectroCoAdapter` when present.

| Operation | Method & Path | Mock Request (Piasters) | Mock Success Response (Piasters) |
| --- | --- | --- | --- |
| **Inquiry** | `POST /v2/electricity/inquiry` | `{ "meter_no": "12345678" }` | `200`: `{ "meter_no": "12345678", "amount_piasters": 12550, "currency": "EGP", "inquiry_ref": "ELC2-INQ-001" }` |
| **Pay** | `POST /v2/electricity/charge` | `{ "meter_no": "12345678", "amount_piasters": 12550, "client_ref": "PAY-123" }` | `200`: `{ "state": "CONFIRMED", "tx_ref": "ELC2-TX-001", "charged_piasters": 12550 }` |
| **Status** | `GET /v2/electricity/transactions/:client_ref` | — | `200`: `{ "client_ref": "PAY-123", "state": "CONFIRMED" \| "DECLINED" \| "PROCESSING", "tx_ref": "ELC2-TX-001" }` |

### 2.3 ElectroCo Error, Timeout & Malformed Payloads (MOCK CONTRACT)
- **Validation Error (`400`):** `{ "error": "VALIDATION_ERROR", "message": "meter_no must be 6-14 digits" }` -> Adapter throws `BadRequestException` / `FAILED` normalization depending on stage.
- **Auth / Signature Failure (`401`):** `{ "error": "INVALID_SIGNATURE", "message": "HMAC signature verification failed" }` -> Adapter surfaces safe provider auth error (never exposes secret) and normalizes payment attempt safely.
- **Rejected / Declined Transaction (`422`):** `{ "state": "DECLINED", "error_code": "METER_SUSPENDED", "message": "Meter account is suspended" }` -> Normalized to `FAILED` (releases held funds).
- **Timeout (`> 10s`):** Request aborted by `AbortController` -> Normalized to `TIMEOUT` (`Payment` -> `UNKNOWN`, funds stay held).
- **Malformed Response (`200` invalid JSON / missing fields):** Adapter treats unparseable post-submit response as `UNKNOWN` (or `FAILED` on inquiry) without crashing the API.

---

## 3. AquaCo (Water Bills – SOAP/XML over HTTP) – MOCK CONTRACT

### Confirmed Rules
- SOAP-style XML over HTTP, slower response profile, different field names/error codes, **rejects payments above the bill amount**.

### 3.1 SOAP Operations (`POST /soap/water`, `Content-Type: text/xml; charset=utf-8`) (MOCK CONTRACT)

- **Inquiry (`SOAPAction: "InquireWaterBill"`):**
```xml
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:InquireWaterBillRequest>
      <aq:SubscriberAccount>WTR-1001</aq:SubscriberAccount>
    </aq:InquireWaterBillRequest>
  </soap:Body>
</soap:Envelope>
```
Success response:
```xml
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:InquireWaterBillResponse>
      <aq:Status>OK</aq:Status>
      <aq:SubscriberAccount>WTR-1001</aq:SubscriberAccount>
      <aq:DueAmount>85.00</aq:DueAmount>
      <aq:BillRef>AQUA-BILL-1001</aq:BillRef>
    </aq:InquireWaterBillResponse>
  </soap:Body>
</soap:Envelope>
```

- **Payment (`SOAPAction: "PayWaterBill"`):**
```xml
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:PayWaterBillRequest>
      <aq:SubscriberAccount>WTR-1001</aq:SubscriberAccount>
      <aq:PaidAmount>85.00</aq:PaidAmount>
      <aq:PayLinkReference>PAY-123</aq:PayLinkReference>
    </aq:PayWaterBillRequest>
  </soap:Body>
</soap:Envelope>
```
Success response:
```xml
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:PayWaterBillResponse>
      <aq:Status>SETTLED</aq:Status>
      <aq:ReceiptNo>AQUA-RCP-9001</aq:ReceiptNo>
    </aq:PayWaterBillResponse>
  </soap:Body>
</soap:Envelope>
```

- **Status Query (`SOAPAction: "GetWaterPaymentStatus"`):** Returns `SETTLED`, `REFUSED`, or `PENDING`.

### 3.2 AquaCo Error, Overpayment, Timeout & Malformed XML (MOCK CONTRACT)
- **Overpayment Refusal (`422` or `200` SOAP Fault/Refusal):**
  ```xml
  <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
    <soap:Body>
      <aq:PayWaterBillResponse>
        <aq:Status>REFUSED</aq:Status>
        <aq:ErrorCode>AQUA_ERR_OVERPAYMENT</aq:ErrorCode>
        <aq:ErrorMessage>Paid amount exceeds outstanding water bill</aq:ErrorMessage>
      </aq:PayWaterBillResponse>
    </soap:Body>
  </soap:Envelope>
  ```
- **Other Error Codes (MOCK):** `AQUA_ERR_NOT_FOUND` (validation/account missing), `AQUA_ERR_ALREADY_PAID`, `AQUA_ERR_UNAUTHORIZED`, `AQUA_ERR_UNAVAILABLE`.
- **Timeout (`> 10s`):** Normalized to `TIMEOUT` -> `UNKNOWN`, held funds preserved.
- **Malformed XML:** Unparseable or missing `<soap:Body>` -> throws safe provider error on inquiry, or normalizes to `UNKNOWN` on payment submission so funds are never prematurely released if biller state is uncertain.

---

## 4. TopUpNet (Mobile Top-Ups – Asynchronous REST + Callbacks) – MOCK CONTRACT

### Confirmed Rules
- REST JSON API, asynchronous payment confirmation (initial payment returns `accepted`), followed later by a callback (`success` or `failure`) with duplicate callback protection.

### 4.1 Synchronous Submission & Status Query (MOCK CONTRACT)

| Operation | Method & Path | Mock Request | Mock Response |
| --- | --- | --- | --- |
| **Inquiry / Validate** | `POST /api/validate` | `{ "phoneNumber": "01012345678", "amount": 50.00 }` | `200`: `{ "valid": true, "amount": 50.00, "quoteRef": "TOP-Q-1" }` |
| **Submit Top-Up** | `POST /api/topup` | `{ "phoneNumber": "01012345678", "amount": 50.00, "referenceNo": "PAY-123", "callbackUrl": "http://.../api/v1/callbacks/topupnet" }` | `202 Accepted`: `{ "status": "ACCEPTED", "providerRef": "TOP-PROV-001" }` |
| **Status Re-Query** | `GET /api/status/:referenceNo` | — | `200`: `{ "referenceNo": "PAY-123", "providerRef": "TOP-PROV-001", "status": "ACCEPTED" \| "SUCCESS" \| "FAILED", "reason"?: "..." }` |

### 4.2 Asynchronous Callback (`POST /api/v1/callbacks/topupnet`) (MOCK CONTRACT)
- **Headers:** `X-TopUpNet-Timestamp` (Unix ms), `X-TopUpNet-Signature` = `HMAC_SHA256(TOPUPNET_CALLBACK_SECRET, "${timestamp}.${rawBody}")` hex-encoded, verified via `crypto.timingSafeEqual`.
- **Payload:**
  ```json
  {
    "eventId": "evt-topup-9001",
    "providerRef": "TOP-PROV-001",
    "referenceNo": "PAY-123",
    "status": "SUCCESS",
    "reason": null,
    "occurredAt": "2026-12-15T12:00:05.000Z"
  }
  ```
- **Error & Edge Cases:**
  - **Invalid/Missing Callback Signature:** `401 Unauthorized` (logged safely without secret exposure; payment unchanged).
  - **Duplicate Callback (same `eventId`):** `200 OK` `{ "status": "IGNORED_DUPLICATE" }` via `callback_events.event_key` unique constraint (`P2002`).
  - **Out-of-Order / Late Callback (payment already `COMPLETED`/`FAILED`/`REFUNDED` via status re-query):** Recorded in `callback_events` as `IGNORED_TERMINAL` and returns `200 OK` without mutating wallet/ledger/payment state.
  - **Malformed Callback Payload:** `400 Bad Request` via validation / parser.
