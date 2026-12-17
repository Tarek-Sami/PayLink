import { createHmac } from 'node:crypto';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  BadGatewayException,
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import express from 'express';
import { BillerProtocol } from '../../../../generated/prisma';
import { Money } from '../../../common/money/money';
import { TopUpNetAdapter } from './topupnet.adapter';

describe('TopUpNetAdapter (TDD Async REST & Callbacks)', () => {
  let server: Server;
  let baseUrl: string;
  const callbackSecret = 'topupnet-test-secret';

  let nextValidateMode: 'OK' | 'INVALID' | 'MALFORMED' | 'DELAY' = 'OK';
  let nextPayMode: 'ACCEPTED' | 'REJECTED' | 'ERROR_500' | 'MALFORMED' = 'ACCEPTED';
  let nextStatusMode: 'SUCCESS' | 'FAILED' | 'ACCEPTED' | 'MALFORMED' = 'SUCCESS';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());

    app.post('/api/validate', async (req, res) => {
      if (nextValidateMode === 'DELAY') {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (nextValidateMode === 'MALFORMED') {
        res.status(200).type('application/json').send('{bad');
        return;
      }
      if (nextValidateMode === 'INVALID') {
        res.status(400).json({ valid: false, message: 'Invalid phone prefix' });
        return;
      }
      const body = req.body as { amount?: number };
      res.json({ valid: true, amount: body.amount ?? 50, quoteRef: 'TOP-Q-1' });
    });

    app.post('/api/topup', (_req, res) => {
      if (nextPayMode === 'REJECTED') {
        res.status(422).json({ status: 'FAILED', message: 'Subscriber inactive' });
        return;
      }
      if (nextPayMode === 'ERROR_500') {
        res.status(503).json({ error: 'TEMP_UNAVAILABLE' });
        return;
      }
      if (nextPayMode === 'MALFORMED') {
        res.status(200).type('application/json').send('{bad');
        return;
      }
      res.status(202).json({ status: 'ACCEPTED', providerRef: 'TOP-PROV-1' });
    });

    app.get('/api/status/:ref', (req, res) => {
      if (nextStatusMode === 'FAILED') {
        res.json({
          referenceNo: req.params.ref,
          providerRef: 'TOP-PROV-1',
          status: 'FAILED',
          reason: 'Carrier declined top-up',
        });
        return;
      }
      if (nextStatusMode === 'ACCEPTED') {
        res.json({
          referenceNo: req.params.ref,
          providerRef: 'TOP-PROV-1',
          status: 'ACCEPTED',
        });
        return;
      }
      if (nextStatusMode === 'MALFORMED') {
        res.status(200).type('application/json').send('{bad');
        return;
      }
      res.json({
        referenceNo: req.params.ref,
        providerRef: 'TOP-PROV-1',
        status: 'SUCCESS',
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
    nextValidateMode = 'OK';
    nextPayMode = 'ACCEPTED';
    nextStatusMode = 'SUCCESS';
  });

  function makeAdapter(timeoutMs = '1500') {
    return new TopUpNetAdapter({
      get: <T>(key: string) =>
        ({
          TOPUPNET_BASE_URL: baseUrl,
          TOPUPNET_CALLBACK_SECRET: callbackSecret,
          BILLER_TIMEOUT_MS: timeoutMs,
        })[key] as unknown as T,
    } as ConfigService);
  }

  it('submits async top-up and receives ACCEPTED outcome', async () => {
    const adapter = makeAdapter();
    const inq = await adapter.inquire({
      billerCode: 'TOPUPNET',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'MOBILE_TOPUP',
      customerReference: '01012345678',
      requestedAmount: Money.of('50.00'),
    });
    expect(inq.billAmount.toString()).toBe('50.00');

    const pay = await adapter.pay({
      paymentId: 1n,
      referenceNo: 'PAY-TOP-1',
      billerCode: 'TOPUPNET',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'MOBILE_TOPUP',
      customerReference: '01012345678',
      amount: Money.of('50.00'),
    });
    expect(pay.outcome).toBe('ACCEPTED');
    expect(pay.billerReference).toBe('TOP-PROV-1');
  });

  it('verifies HMAC callback signatures using constant-time comparison and rejects tampered ones', () => {
    const adapter = makeAdapter();
    const payload = {
      eventId: 'evt-1',
      providerRef: 'TOP-PROV-1',
      referenceNo: 'PAY-TOP-1',
      status: 'SUCCESS',
    };
    const rawBody = JSON.stringify(payload);
    const ts = `${Date.now()}`;
    const sig = createHmac('sha256', callbackSecret)
      .update(`${ts}.${rawBody}`)
      .digest('hex');

    const verified = adapter.verifyCallback(
      {
        'x-topupnet-timestamp': ts,
        'x-topupnet-signature': sig,
      },
      rawBody,
      payload,
    );
    expect(verified.eventKey).toBe('evt-1');
    expect(verified.outcome).toBe('COMPLETED');

    expect(() =>
      adapter.verifyCallback(
        {
          'x-topupnet-timestamp': ts,
          'x-topupnet-signature': 'f'.repeat(64),
        },
        rawBody,
        payload,
      ),
    ).toThrow(UnauthorizedException);
  });

  it('normalizes TopUpNet inquiry errors, pay failures/timeouts, queryStatus states, and invalid callback payloads', async () => {
    const adapter = makeAdapter();

    nextValidateMode = 'INVALID';
    await expect(
      adapter.inquire({
        billerCode: 'TOPUPNET',
        protocol: BillerProtocol.REST_JSON,
        serviceCode: 'MOBILE_TOPUP',
        customerReference: 'bad',
      }),
    ).rejects.toThrow(BadRequestException);

    nextValidateMode = 'MALFORMED';
    await expect(
      adapter.inquire({
        billerCode: 'TOPUPNET',
        protocol: BillerProtocol.REST_JSON,
        serviceCode: 'MOBILE_TOPUP',
        customerReference: '010',
      }),
    ).rejects.toThrow(BadGatewayException);

    nextValidateMode = 'DELAY';
    await expect(
      makeAdapter('60').inquire({
        billerCode: 'TOPUPNET',
        protocol: BillerProtocol.REST_JSON,
        serviceCode: 'MOBILE_TOPUP',
        customerReference: '010',
      }),
    ).rejects.toThrow(BadGatewayException);

    nextPayMode = 'REJECTED';
    const rejectedPay = await adapter.pay({
      paymentId: 2n,
      referenceNo: 'PAY-TOP-2',
      billerCode: 'TOPUPNET',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'MOBILE_TOPUP',
      customerReference: '01012345678',
      amount: Money.of('50.00'),
    });
    expect(rejectedPay.outcome).toBe('FAILED');

    nextPayMode = 'ERROR_500';
    expect(
      (
        await adapter.pay({
          paymentId: 3n,
          referenceNo: 'PAY-TOP-3',
          billerCode: 'TOPUPNET',
          protocol: BillerProtocol.REST_JSON,
          serviceCode: 'MOBILE_TOPUP',
          customerReference: '01012345678',
          amount: Money.of('50.00'),
        })
      ).outcome,
    ).toBe('TIMEOUT');

    nextPayMode = 'MALFORMED';
    expect(
      (
        await adapter.pay({
          paymentId: 4n,
          referenceNo: 'PAY-TOP-4',
          billerCode: 'TOPUPNET',
          protocol: BillerProtocol.REST_JSON,
          serviceCode: 'MOBILE_TOPUP',
          customerReference: '01012345678',
          amount: Money.of('50.00'),
        })
      ).outcome,
    ).toBe('TIMEOUT');

    nextStatusMode = 'SUCCESS';
    expect(
      (
        await adapter.queryStatus({
          paymentId: 2n,
          referenceNo: 'PAY-TOP-2',
          billerCode: 'TOPUPNET',
        })
      ).outcome,
    ).toBe('COMPLETED');

    nextStatusMode = 'FAILED';
    expect(
      (
        await adapter.queryStatus({
          paymentId: 2n,
          referenceNo: 'PAY-TOP-2',
          billerCode: 'TOPUPNET',
        })
      ).outcome,
    ).toBe('FAILED');

    nextStatusMode = 'ACCEPTED';
    expect(
      (
        await adapter.queryStatus({
          paymentId: 2n,
          referenceNo: 'PAY-TOP-2',
          billerCode: 'TOPUPNET',
        })
      ).outcome,
    ).toBe('TIMEOUT');

    nextStatusMode = 'MALFORMED';
    expect(
      (
        await adapter.queryStatus({
          paymentId: 2n,
          referenceNo: 'PAY-TOP-2',
          billerCode: 'TOPUPNET',
        })
      ).outcome,
    ).toBe('TIMEOUT');

    const failPayload = {
      eventId: 'evt-fail',
      providerRef: 'TOP-PROV-2',
      referenceNo: 'PAY-TOP-2',
      status: 'FAILED',
      reason: 'Carrier timeout',
    };
    const rawFail = JSON.stringify(failPayload);
    const ts = `${Date.now()}`;
    const failSig = createHmac('sha256', callbackSecret)
      .update(`${ts}.${rawFail}`)
      .digest('hex');
    const parsedFail = adapter.verifyCallback(
      { 'x-topupnet-timestamp': ts, 'x-topupnet-signature': failSig },
      rawFail,
      failPayload,
    );
    expect(parsedFail.outcome).toBe('FAILED');
    expect(parsedFail.reason).toBe('Carrier timeout');

    // Missing required fields in validly signed payload -> BadRequestException
    const badBody = { eventId: 'evt-bad', status: 'UNKNOWN_STATUS' };
    const rawBad = JSON.stringify(badBody);
    const badSig = createHmac('sha256', callbackSecret)
      .update(`${ts}.${rawBad}`)
      .digest('hex');
    expect(() =>
      adapter.verifyCallback(
        { 'x-topupnet-timestamp': ts, 'x-topupnet-signature': badSig },
        rawBad,
        badBody,
      ),
    ).toThrow(BadRequestException);
  });
});
