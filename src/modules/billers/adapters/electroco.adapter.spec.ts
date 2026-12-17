import { createHmac } from 'node:crypto';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import express from 'express';
import { BillerProtocol } from '../../../../generated/prisma';
import { Money } from '../../../common/money/money';
import { ElectroCoAdapter } from './electroco.adapter';

describe('ElectroCoAdapter (TDD vs Isolated Mock Server)', () => {
  let server: Server;
  let baseUrl: string;
  const v2Secret = 'test-electroco-v2-secret';
  let nextMode:
    | 'OK'
    | 'VALIDATION_ERROR'
    | 'DECLINED'
    | 'DELAY'
    | 'MALFORMED'
    | 'BAD_RES_SIG' = 'OK';
  let lastRequestBody: Record<string, unknown> | null = null;
  let lastVersionPath = '';

  function sign(secret: string, ts: string, method: string, path: string, body: string) {
    return createHmac('sha256', secret)
      .update(`${ts}.${method}.${path}.${body}`)
      .digest('hex');
  }

  beforeAll(async () => {
    const app = express();
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
        },
      }),
    );

    // v1 endpoints
    app.post('/v1/inquire', (req, res) => {
      lastVersionPath = '/v1/inquire';
      lastRequestBody = req.body as Record<string, unknown>;
      res.json({
        meterNumber: lastRequestBody.meterNumber,
        amount: 125.5,
        currency: 'EGP',
        inquiryRef: 'ELC1-INQ-1',
      });
    });

    app.post('/v1/pay', (req, res) => {
      lastVersionPath = '/v1/pay';
      lastRequestBody = req.body as Record<string, unknown>;
      res.json({ status: 'PAID', transactionId: 'ELC1-TX-1', amount: 125.5 });
    });

    // v2 signed endpoints (piasters)
    app.use('/v2', (req, res, next) => {
      const ts = req.header('x-timestamp') ?? '';
      const sig = req.header('x-signature') ?? '';
      const raw = (req as unknown as { rawBody?: string }).rawBody ?? '';
      const expected = sign(v2Secret, ts, req.method, req.originalUrl, raw);
      if (!ts || sig !== expected) {
        res.status(401).json({
          error: 'INVALID_SIGNATURE',
          message: 'HMAC signature verification failed',
        });
        return;
      }
      next();
    });

    app.post('/v2/electricity/inquiry', (req, res) => {
      lastVersionPath = '/v2/electricity/inquiry';
      lastRequestBody = req.body as Record<string, unknown>;
      if (nextMode === 'VALIDATION_ERROR') {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid meter_no' });
        return;
      }
      res.json({
        meter_no: lastRequestBody.meter_no,
        amount_piasters: 12550,
        currency: 'EGP',
        inquiry_ref: 'ELC2-INQ-1',
      });
    });

    app.post('/v2/electricity/charge', async (req, res) => {
      lastVersionPath = '/v2/electricity/charge';
      lastRequestBody = req.body as Record<string, unknown>;

      if (nextMode === 'DELAY') {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (nextMode === 'MALFORMED') {
        res.status(200).type('application/json').send('{bad-json');
        return;
      }
      if (nextMode === 'DECLINED') {
        res.status(422).json({
          state: 'DECLINED',
          error_code: 'METER_SUSPENDED',
          message: 'Meter suspended',
        });
        return;
      }

      const payload = JSON.stringify({
        state: 'CONFIRMED',
        tx_ref: 'ELC2-TX-1',
        charged_piasters: lastRequestBody.amount_piasters,
      });
      const resTs = `${Date.now()}`;
      const resSig =
        nextMode === 'BAD_RES_SIG'
          ? '0'.repeat(64)
          : sign(v2Secret, resTs, 'POST', '/v2/electricity/charge', payload);

      res
        .setHeader('X-Response-Timestamp', resTs)
        .setHeader('X-Response-Signature', resSig)
        .type('application/json')
        .send(payload);
    });

    app.get('/v2/electricity/transactions/:client_ref', (req, res) => {
      res.json({
        client_ref: req.params.client_ref,
        state: 'CONFIRMED',
        tx_ref: 'ELC2-TX-DELAYED',
      });
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    nextMode = 'OK';
    lastRequestBody = null;
    lastVersionPath = '';
  });

  function makeAdapter(version: 'v1' | 'v2', secret = v2Secret, timeoutMs = 1500) {
    const map: Record<string, string> = {
      ELECTROCO_BASE_URL: baseUrl,
      ELECTROCO_API_VERSION: version,
      ELECTROCO_V2_SECRET: secret,
      BILLER_TIMEOUT_MS: `${timeoutMs}`,
    };
    return new ElectroCoAdapter({
      get: <T>(key: string) => map[key] as unknown as T,
    } as ConfigService);
  }

  it('supports v1 inquiry and payment in EGP pounds', async () => {
    const adapter = makeAdapter('v1');
    const inq = await adapter.inquire({
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
    });
    expect(lastVersionPath).toBe('/v1/inquire');
    expect(inq.billAmount.toString()).toBe('125.50');

    const pay = await adapter.pay({
      paymentId: 1n,
      referenceNo: 'PAY-1',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('125.50'),
    });
    expect(lastVersionPath).toBe('/v1/pay');
    expect(lastRequestBody?.amount).toBe(125.5);
    expect(pay.outcome).toBe('COMPLETED');
  });

  it('supports v2 signed requests and exact EGP <-> piaster conversions', async () => {
    const adapter = makeAdapter('v2');
    const inq = await adapter.inquire({
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
    });
    expect(lastVersionPath).toBe('/v2/electricity/inquiry');
    expect(lastRequestBody?.meter_no).toBe('12345678');
    expect(inq.billAmount.toString()).toBe('125.50');

    const pay = await adapter.pay({
      paymentId: 2n,
      referenceNo: 'PAY-2',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('125.50'),
    });
    expect(lastVersionPath).toBe('/v2/electricity/charge');
    expect(lastRequestBody?.amount_piasters).toBe(12550);
    expect(pay.outcome).toBe('COMPLETED');
    expect(pay.billerReference).toBe('ELC2-TX-1');
  });

  it('rejects invalid HMAC signatures on server (401) and adapter response verification', async () => {
    const badSecretAdapter = makeAdapter('v2', 'wrong-secret');
    await expect(
      badSecretAdapter.inquire({
        billerCode: 'ELECTROCO',
        protocol: BillerProtocol.REST_JSON,
        serviceCode: 'ELECTRICITY_BILL',
        customerReference: '12345678',
      }),
    ).rejects.toThrow(/signature|auth/i);

    nextMode = 'BAD_RES_SIG';
    const adapter = makeAdapter('v2');
    const res = await adapter.pay({
      paymentId: 3n,
      referenceNo: 'PAY-3',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('50.00'),
    });
    expect(res.outcome).toBe('TIMEOUT'); // Uncertain response signature treated safely as UNKNOWN
  });

  it('handles declined transactions, timeouts, malformed JSON, and status re-queries', async () => {
    const adapter = makeAdapter('v2', v2Secret, 80);

    nextMode = 'DECLINED';
    const declined = await adapter.pay({
      paymentId: 4n,
      referenceNo: 'PAY-4',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('50.00'),
    });
    expect(declined.outcome).toBe('FAILED');
    expect(declined.reason).toContain('Meter suspended');

    nextMode = 'DELAY';
    const timedOut = await adapter.pay({
      paymentId: 5n,
      referenceNo: 'PAY-5',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('50.00'),
    });
    expect(timedOut.outcome).toBe('TIMEOUT');

    nextMode = 'MALFORMED';
    const malformed = await adapter.pay({
      paymentId: 6n,
      referenceNo: 'PAY-6',
      billerCode: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'ELECTRICITY_BILL',
      customerReference: '12345678',
      amount: Money.of('50.00'),
    });
    expect(malformed.outcome).toBe('TIMEOUT');

    nextMode = 'OK';
    const statusRes = await adapter.queryStatus({
      paymentId: 5n,
      referenceNo: 'PAY-5',
      billerCode: 'ELECTROCO',
    });
    expect(statusRes.outcome).toBe('COMPLETED');
    expect(statusRes.billerReference).toBe('ELC2-TX-DELAYED');
  });
});
