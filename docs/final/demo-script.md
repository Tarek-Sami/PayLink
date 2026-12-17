# PayLink Phase 2 — 8-Minute Live Demonstration Script

> **Preconditions:** Terminal at repository root with `docker compose` running cleanly (`app`, `worker`, `postgres`, `rabbitmq`, `mock-billers` all `healthy`) and `migrator` schema + `prisma/seed.ts` applied (`serviceId=1 ELECTROCO`, `serviceId=2 AQUACO`, `serviceId=3 TOPUPNET`). Export `BASE_URL="http://localhost:3000"` and a fresh run tag `RUN_ID="$(date +%s)"` before starting so repeat rehearsals use unique idempotency keys and CSV filenames.

---

## Timed Run-of-Show (`0:00` – `8:00`)

| Time | Topic | Presenter Action | What to Point Out |
| --- | --- | --- | --- |
| **0:00 – 0:45** | **System Architecture & Health** | Run `docker compose ps` and `curl -s "$BASE_URL/health"`; open Swagger `$BASE_URL/docs`. | Event-driven modular monolith (`app` HTTP API + separated `worker` container), PostgreSQL 17 (`127.0.0.1` loopback), internal RabbitMQ + 3 mock billers (`4001–4003`), Swagger showing `40` endpoints. |
| **0:45 – 1:45** | **Customer Registration, KYC & Wallet Top-Up** | Register customer (or log in if already seeded), extract `accessToken`, upgrade KYC (`BASIC -> VERIFIED`), top up `500.00 EGP`, inspect wallet & ledger. | Double-entry `LedgerEntry` (`TOPUP_CREDIT`) and exact `Decimal` balances (`availableBalance: "500.00"`, `heldBalance: "0.00"`). |
| **1:45 – 3:00** | **Successful Bill Payment (ElectroCo v2)** | Quote fee (`GET /fees/calculate`), bill inquiry (`customerReference` + `inputPayload`), execute `POST /api/v1/payments` with `Idempotency-Key`, repeat same call. | `ElectroCoAdapter` converts `125.50 EGP -> 12550 piasters` + HMAC `X-Signature`; retry returns exact same `payment.referenceNo` (`duplicate: true`) without double charge; fee added (`FIXED`/`PERCENTAGE`/`TIERED`/`PROMOTION`). |
| **3:00 – 4:15** | **Failed Payment + Support-Approved Refund** | Pay AquaCo above mock bill (`120.00` vs `85.00`) -> `FAILED` (`HOLD_RELEASE`); submit Customer refund on ElectroCo payment -> use promoted `SUPP_TOKEN` -> `APPROVE` -> `REFUNDED`. | `FAILED` auto-releases held funds (`ADR-004`); `COMPLETED -> REFUNDED` creates `REFUND_CREDIT` ledger entry strictly after Support approval. |
| **4:15 – 5:15** | **Async Biller Callbacks, Notifications & Outbox/RabbitMQ** | Execute TopUpNet payment (with `topUpNetAutoCallback` enabled in Pre-Demo Setup), poll `GET /api/v1/payments/$TOPUP_REF` until `COMPLETED` (max `15s`), allow `~5s` for `OutboxRelayService` cron, and inspect `GET /api/v1/notifications`, `outbox_events`, and RabbitMQ queues. | TopUpNet returns `202 Accepted` keeping funds `HELD` (`SENT_TO_BILLER`) until signed HMAC callback confirms (`COMPLETED`); `OutboxRelayService` publishes to `paylink.events` every `5s`; `SMS/Email/Push` failures never roll back payments (`Hard Case 5`). |
| **5:15 – 6:15** | **Reconciliation Discrepancy Detection** | Upload CSV marking the `FAILED` AquaCo payment `$AQUA_REF` as `SETTLED` (unique `fileName`); inspect `GET /api/v1/reconciliation/reports`. | `ReconciliationService` flags `STATUS_MISMATCH` & `DISCREPANCY_FOUND` for Support review **without** mutating wallet balances or `payments.status` (`Hard Case 7`). |
| **6:15 – 7:15** | **Tests, Coverage Gate & CI/CD Definition** | Run `npm run test:cov` + `node scripts/ci/check-coverage.mjs` and open `.github/workflows/ci.yml`. | `38/38` suites (`138/138` tests), `>75%` overall / `>83%` domain line coverage (`>70%` gate), `6/6` E2E suites. **Explicit note:** CI workflow is defined and executed locally, and has **not** run remotely on GitHub Actions because `git push` was disabled. |
| **7:15 – 8:00** | **Docker Deployment, Rollback & Honest NFR Recap** | Show [operations-and-rollback-runbook.md](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docs/deployment/operations-and-rollback-runbook.md) (`503 -> rollback -> 200`) and summarize `k6` NFR result. | Zero-data-loss rollback proof (`3282` payments untouched) + honest `88.85 req/s` clean sustained `k6` result vs `100 pps` target (WSL2 `WALWrite`/`WalSync` waits). |

---

## Pre-Demo One-Time Setup (`Support Account` & `Mock Auto-Callback`)

> **Why this is required:** `prisma/seed.ts` seeds billers (`ELECTROCO=1`, `AQUACO=2`, `TOPUPNET=3`), fee rules, and payment policies without creating any user accounts, and `POST /api/v1/auth/register` always creates `CUSTOMER` accounts. Promote `demo.support@paylink.test` to `SUPPORT` **before** logging in so the JWT carries `"role":"SUPPORT"`, and enable `topUpNetAutoCallback` on `mock-billers` (`:4003/_mock/faults` has no host port exposure and no auth).

```bash
export BASE_URL="http://localhost:3000"
export RUN_ID="$(date +%s)"

# 1. Register Support user (ignore HTTP 409 if already created in a prior rehearsal)
curl -s -X POST "$BASE_URL/api/v1/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"fullName":"Demo Support","email":"demo.support@paylink.test","phone":"01099887767","password":"SupportPass123!"}' >/dev/null

# 2. Promote role in PostgreSQL using the live Compose DB credentials
docker compose exec -T postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "UPDATE users SET role = '\''SUPPORT'\'' WHERE email = '\''demo.support@paylink.test'\'';"'

# 3. Log in AFTER role promotion so the JWT contains role SUPPORT
SUPP_TOKEN=$(curl -s -X POST "$BASE_URL/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"demo.support@paylink.test","password":"SupportPass123!"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.accessToken ?? '');")

# 4. Enable automatic signed TopUpNet webhook callback inside mock-billers (internal port 4003)
docker compose exec -T mock-billers node -e \
  "fetch('http://127.0.0.1:4003/_mock/faults',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({topUpNetAutoCallback:true,topUpNetCallbackDelayMs:1500})}).then(r=>r.text()).then(console.log)"
```

---

## Exact Commands & API Payloads

### Step 1 (`0:00 – 0:45`): Verify Stack Health & Swagger
```bash
docker compose ps
curl -s "$BASE_URL/health"
# Expected: {"status":"ok","checks":{"database":"up","rabbitmq":"up"}}
```
Open Swagger UI in browser: `http://localhost:3000/docs`.

### Step 2 (`0:45 – 1:45`): Register (or Log In), Upgrade KYC, Top Up & Inspect Ledger
```bash
# Register fresh customer; if demo.user@paylink.test already exists (HTTP 409), log in instead:
AUTH_RES=$(curl -s -X POST "$BASE_URL/api/v1/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"fullName":"Demo Customer","email":"demo.user@paylink.test","phone":"01099887766","password":"DemoPass123!"}')
CUST_TOKEN=$(printf '%s' "$AUTH_RES" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.accessToken ?? '');")
if [ -z "$CUST_TOKEN" ]; then
  CUST_TOKEN=$(curl -s -X POST "$BASE_URL/api/v1/auth/login" \
    -H "Content-Type: application/json" \
    -d '{"email":"demo.user@paylink.test","password":"DemoPass123!"}' \
    | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.accessToken ?? '');")
fi

curl -s -X PATCH "$BASE_URL/api/v1/accounts/me/verification" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -d '{"verificationLevel":"VERIFIED"}'

curl -s -X POST "$BASE_URL/api/v1/wallets/topups" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -d '{"method":"CARD_SIMULATED","amount":"500.00"}'

curl -s "$BASE_URL/api/v1/wallets/me" -H "Authorization: Bearer $CUST_TOKEN"
curl -s "$BASE_URL/api/v1/wallets/me/ledger" -H "Authorization: Bearer $CUST_TOKEN"
```

### Step 3 (`1:45 – 3:00`): Fee Quote, Inquiry (`CreateInquiryDto`), ElectroCo v2 Payment & Idempotency
```bash
curl -s "$BASE_URL/api/v1/fees/calculate?serviceId=1&amount=125.50" \
  -H "Authorization: Bearer $CUST_TOKEN"

# customerReference is required by CreateInquiryDto
curl -s -X POST "$BASE_URL/api/v1/inquiries" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -d '{"serviceId":"1","customerReference":"12345678","inputPayload":{"meterNumber":"12345678"}}'

# Execute payment and extract payment.referenceNo
ELEC_REF=$(curl -s -X POST "$BASE_URL/api/v1/payments" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-elec-$RUN_ID" \
  -d '{"serviceId":"1","customerReference":"12345678","inputPayload":{"meterNumber":"12345678"},"amount":"125.50"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.payment.referenceNo);")
echo "ELEC_REF=$ELEC_REF"

# Replay exact same Idempotency-Key -> duplicate:true, identical referenceNo, zero duplicate debit
curl -s -X POST "$BASE_URL/api/v1/payments" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-elec-$RUN_ID" \
  -d '{"serviceId":"1","customerReference":"12345678","inputPayload":{"meterNumber":"12345678"},"amount":"125.50"}'
```

### Step 4 (`3:00 – 4:15`): AquaCo Refusal (`FAILED`) + Completed Payment Refund (`REFUNDED`)
```bash
# AquaCo overpayment refusal (120.00 > default mock bill 85.00) -> status FAILED, hold released automatically
AQUA_REF=$(curl -s -X POST "$BASE_URL/api/v1/payments" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-aqua-fail-$RUN_ID" \
  -d '{"serviceId":"2","customerReference":"WTR-1001","inputPayload":{"subscriberAccount":"WTR-1001"},"amount":"120.00"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.payment.referenceNo);")
echo "AQUA_REF=$AQUA_REF"

# Customer submits refund request on completed ElectroCo payment -> returns root { id, status: "PENDING", ... }
REFUND_ID=$(curl -s -X POST "$BASE_URL/api/v1/payments/$ELEC_REF/refund-requests" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -d '{"reason":"Customer duplicate household utility payment"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.id);")
echo "REFUND_ID=$REFUND_ID"

# Support approves refund -> payment transitions COMPLETED -> REFUNDED with REFUND_CREDIT ledger entry
curl -s -X PATCH "$BASE_URL/api/v1/refund-requests/$REFUND_ID/review" \
  -H "Authorization: Bearer $SUPP_TOKEN" -H "Content-Type: application/json" \
  -d '{"decision":"APPROVE","note":"Verified biller settlement"}'
```

### Step 5 (`4:15 – 5:15`): TopUpNet Async Payment, Signed Callback, Outbox (`5s` Cron) & Notifications
```bash
# Returns SENT_TO_BILLER while TopUpNet processes async payment; HMAC callback fires after 1.5s
TOPUP_REF=$(curl -s -X POST "$BASE_URL/api/v1/payments" \
  -H "Authorization: Bearer $CUST_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-topup-$RUN_ID" \
  -d '{"serviceId":"3","customerReference":"01012345678","inputPayload":{"phoneNumber":"01012345678"},"amount":"50.00"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.error('initial_status=' + d.payment.status);process.stdout.write(d.payment.referenceNo);")

# Poll GET /api/v1/payments/$TOPUP_REF every 1s (max 15s) until HMAC callback transitions SENT_TO_BILLER -> COMPLETED
STATUS=""
for i in $(seq 1 15); do
  PAYMENT_JSON=$(curl -s "$BASE_URL/api/v1/payments/$TOPUP_REF" -H "Authorization: Bearer $CUST_TOKEN")
  STATUS=$(printf '%s' "$PAYMENT_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.status ?? 'UNKNOWN');")
  echo "TopUpNet poll $i/15: status=$STATUS"
  if [ "$STATUS" = "COMPLETED" ]; then
    break
  fi
  sleep 1
done
if [ "$STATUS" != "COMPLETED" ]; then
  echo "ERROR: TopUpNet payment $TOPUP_REF did not reach COMPLETED within 15s (last status: $STATUS)" >&2
  exit 1
fi
echo "$PAYMENT_JSON"

# Allow up to 5s for worker OutboxRelayService (@Cron EVERY_5_SECONDS) to publish payment.completed to RabbitMQ
sleep 5

# Inspect delivered SMS, Email, Push notifications
curl -s "$BASE_URL/api/v1/notifications" -H "Authorization: Bearer $CUST_TOKEN"

# Show Outbox events published & RabbitMQ queues drained (uses live Compose DB credentials)
docker compose exec -T postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT event_type, COUNT(*), COUNT(published_at) AS published FROM outbox_events GROUP BY event_type;"'
docker compose exec -T rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged
```

### Step 6 (`5:15 – 6:15`): Reconciliation Discrepancy Report (`Hard Case 7`)
```bash
# Support uploads CSV declaring failed $AQUA_REF as SETTLED -> flags STATUS_MISMATCH
# Unique fileName per run avoids 409 Conflict on duplicate settlement file uploads
curl -s -X POST "$BASE_URL/api/v1/reconciliation/settlements" \
  -H "Authorization: Bearer $SUPP_TOKEN" -H "Content-Type: application/json" \
  -d "{\"billerCode\":\"AQUACO\",\"fileName\":\"aquaco-demo-$RUN_ID.csv\",\"format\":\"CSV\",\"settlementDate\":\"2026-12-15\",\"csvContent\":\"external_reference,payment_reference,amount,status,settled_at\nEXT-DEMO-$RUN_ID,$AQUA_REF,120.00,SETTLED,2026-12-15T12:00:00Z\"}"

curl -s "$BASE_URL/api/v1/reconciliation/reports" -H "Authorization: Bearer $SUPP_TOKEN"
```

### Step 7 & Step 8 (`6:15 – 8:00`): Tests, Coverage & CI/CD Status
```bash
npm run test:cov
node scripts/ci/check-coverage.mjs
npm run test:e2e
docker compose config --quiet
```
Close by showing [.github/workflows/ci.yml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/.github/workflows/ci.yml), clearly noting that all steps ran locally rather than on remote GitHub Actions runners (`git push` disabled), and recapping rollback proof + honest `88.85 req/s` vs `100 pps` WSL2 finding.