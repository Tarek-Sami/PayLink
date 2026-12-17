import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';

const baseUrl = __ENV.BASE_URL || 'http://app:3000';
const targetRate = Number(__ENV.TARGET_RPS || 100);
const duration = __ENV.DURATION || '60s';
const runId = __ENV.RUN_ID || String(Date.now());

const configData = new SharedArray('k6_tokens', function () {
  return [JSON.parse(open('/scripts/k6-tokens.json'))];
})[0];

export const options = {
  scenarios: {
    sustained_payments: {
      executor: 'constant-arrival-rate',
      rate: targetRate,
      timeUnit: '1s',
      duration,
      preAllocatedVUs: 160,
      maxVUs: 250,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const idx = exec.scenario.iterationInTest % configData.tokens.length;
  const token = configData.tokens[idx];
  const idemKey = `k6-${runId}-${__VU}-${__ITER}`;

  const payload = JSON.stringify({
    serviceId: configData.serviceId,
    customerReference: '12345678',
    inputPayload: { meterNumber: '12345678' },
    amount: '10.00',
  });

  const res = http.post(`${baseUrl}/api/v1/payments`, payload, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idemKey,
    },
    timeout: '10s',
  });

  check(res, {
    'status is 201': (r) => r.status === 201,
    'payment completed': (r) => {
      try {
        return JSON.parse(r.body).payment?.status === 'COMPLETED';
      } catch {
        return false;
      }
    },
  });
}
