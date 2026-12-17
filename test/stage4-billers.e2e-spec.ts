import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  createAquaCoMockApp,
  createDefaultMockFaultState,
  createElectroCoMockApp,
  createTopUpNetMockApp,
  MockFaultState,
} from '../src/mock-billers/mock-biller-servers';
import { PaymentStatusRequeryService } from '../src/modules/payments/payment-status-requery.service';
import { seedDatabase } from '../prisma/seed';
import { AppModule } from './../src/app.module';
import { createTestPrismaClient } from './helpers/test-db';

describe('Stage 4 Biller Integrations & Hard Cases (e2e)', () => {
  let app: INestApplication<App>;
  let electroServer: Server;
  let aquaServer: Server;
  let topUpServer: Server;
  let faultState: MockFaultState;
  let signTopUpCallback: (rawBody: string, ts?: string) => { ts: string; sig: string };
  let requeryService: PaymentStatusRequeryService;

  const prisma = createTestPrismaClient();
  const electroSecret = 'e2e-electro-v2-secret';
  const topUpSecret = 'e2e-topup-cb-secret';

  beforeAll(async () => {
    faultState = createDefaultMockFaultState();

    const { app: electroApp } = createElectroCoMockApp(electroSecret, faultState);
    const { app: aquaApp } = createAquaCoMockApp(faultState);
    const topUpMock = createTopUpNetMockApp(topUpSecret, faultState);
    signTopUpCallback = topUpMock.signCallback;

    await new Promise<void>((resolve) => {
      electroServer = electroApp.listen(0, '127.0.0.1', () => {
        const addr = electroServer.address() as AddressInfo;
        process.env.ELECTROCO_BASE_URL = `http://127.0.0.1:${addr.port}`;
        process.env.ELECTROCO_API_VERSION = 'v2';
        process.env.ELECTROCO_V2_SECRET = electroSecret;
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      aquaServer = aquaApp.listen(0, '127.0.0.1', () => {
        const addr = aquaServer.address() as AddressInfo;
        process.env.AQUACO_BASE_URL = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      topUpServer = topUpMock.app.listen(0, '127.0.0.1', () => {
        const addr = topUpServer.address() as AddressInfo;
        process.env.TOPUPNET_BASE_URL = `http://127.0.0.1:${addr.port}`;
        process.env.TOPUPNET_CALLBACK_SECRET = topUpSecret;
        resolve();
      });
    });

    process.env.BILLER_TIMEOUT_MS = '250';

    await prisma.$connect();
    await seedDatabase(prisma);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    requeryService = moduleFixture.get(PaymentStatusRequeryService);
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([
      new Promise<void>((resolve) => electroServer.close(() => resolve())),
      new Promise<void>((resolve) => aquaServer.close(() => resolve())),
      new Promise<void>((resolve) => topUpServer.close(() => resolve())),
    ]);
    await prisma.$disconnect();
  });

  beforeEach(() => {
    Object.assign(faultState, createDefaultMockFaultState());
  });

  async function registerAndFundCustomer(balance = '500.00') {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        fullName: 'Stage4 Customer',
        email: `s4-${suffix}@paylink.test`,
        phone: `010${suffix.slice(-8).padStart(8, '0')}`,
        password: 'Password123!',
      })
      .expect(201);
    const token = (reg.body as { accessToken: string }).accessToken;

    await request(app.getHttpServer())
      .post('/api/v1/wallets/topups')
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CARD_SIMULATED', amount: balance })
      .expect(201);

    const billersRes = await request(app.getHttpServer())
      .get('/api/v1/billers')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const billers = billersRes.body as Array<{
      code: string;
      services: Array<{ id: string; code: string }>;
    }>;

    return {
      token,
      electroServiceId: billers.find((b) => b.code === 'ELECTROCO')!.services[0].id,
      aquaServiceId: billers.find((b) => b.code === 'AQUACO')!.services[0].id,
      topUpServiceId: billers.find((b) => b.code === 'TOPUPNET')!.services[0].id,
    };
  }

  it('Hard Case 2 (Timeout -> UNKNOWN -> Held Funds -> Delayed Confirmation) + Outage Isolation', async () => {
    const { token, electroServiceId, aquaServiceId } =
      await registerAndFundCustomer('500.00');

    // Simulate slow/timeout ElectroCo (exceeds BILLER_TIMEOUT_MS=250)
    faultState.electroCoMode = 'DELAYED_CONFIRM';

    const payRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s4-timeout-${Date.now()}`)
      .send({
        serviceId: electroServiceId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);

    const payment = (
      payRes.body as { payment: { id: string; referenceNo: string; status: string } }
    ).payment;
    expect(payment.status).toBe('UNKNOWN');

    // Held funds remain held while UNKNOWN
    let wallet = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((wallet.body as { availableBalance: string }).availableBalance).toBe(
      '398.00',
    );
    expect((wallet.body as { heldBalance: string }).heldBalance).toBe('102.00');

    // NFR-03: ElectroCo outage/delay does not stop AquaCo payments
    const aquaRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s4-aqua-ok-${Date.now()}`)
      .send({
        serviceId: aquaServiceId,
        customerReference: 'WTR-1001',
        inputPayload: { subscriberAccount: 'WTR-1001' },
        amount: '85.00',
      })
      .expect(201);
    expect((aquaRes.body as { payment: { status: string } }).payment.status).toBe(
      'COMPLETED',
    );

    // Before 1 minute has elapsed, immediate check must NOT consume attempt prematurely
    const prematureCheck = await requeryService.requeryPaymentById(
      BigInt(payment.id),
    );
    expect(prematureCheck).toBe('UNKNOWN');

    // Delayed re-query after +1 minute resolves ElectroCo payment to COMPLETED without duplicate charge
    const afterOneMinute = new Date(Date.now() + 65_000);
    const resolvedStatus = await requeryService.requeryPaymentById(
      BigInt(payment.id),
      afterOneMinute,
    );
    expect(resolvedStatus).toBe('COMPLETED');

    // Repeated re-query must remain idempotent
    const secondRequery = await requeryService.requeryPaymentById(
      BigInt(payment.id),
      afterOneMinute,
    );
    expect(secondRequery).toBe('COMPLETED');

    wallet = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    // 500 - 102 (ElectroCo) - 87 (AquaCo 85 + 2 fee) = 311.00, held = 0.00
    expect((wallet.body as { availableBalance: string }).availableBalance).toBe(
      '311.00',
    );
    expect((wallet.body as { heldBalance: string }).heldBalance).toBe('0.00');
  });

  it('Hard Case 3: AquaCo SOAP overpayment refusal releases held funds and marks FAILED', async () => {
    const { token, aquaServiceId } = await registerAndFundCustomer('300.00');
    faultState.aquaCoBillAmount = '50.00';

    const payRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s4-aqua-fail-${Date.now()}`)
      .send({
        serviceId: aquaServiceId,
        customerReference: 'WTR-1001',
        inputPayload: { subscriberAccount: 'WTR-1001' },
        amount: '120.00', // Exceeds 50.00 bill -> AQUA_ERR_OVERPAYMENT
      })
      .expect(201);

    const payment = (
      payRes.body as { payment: { status: string; failureReason: string } }
    ).payment;
    expect(payment.status).toBe('FAILED');
    expect(payment.failureReason).toContain('AQUA_ERR_OVERPAYMENT');

    const wallet = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((wallet.body as { availableBalance: string }).availableBalance).toBe(
      '300.00',
    );
    expect((wallet.body as { heldBalance: string }).heldBalance).toBe('0.00');
  });

  it('Hard Case 6: TopUpNet async acceptance, HMAC callback, duplicate & out-of-order callback protection', async () => {
    const { token, topUpServiceId } = await registerAndFundCustomer('200.00');

    const payRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s4-topup-${Date.now()}`)
      .send({
        serviceId: topUpServiceId,
        customerReference: '01012345678',
        inputPayload: { phoneNumber: '01012345678' },
        amount: '50.00',
      })
      .expect(201);

    const payment = (
      payRes.body as {
        payment: { referenceNo: string; status: string; billerReference: string };
      }
    ).payment;
    expect(payment.status).toBe('SENT_TO_BILLER');

    const cbPayload = JSON.stringify({
      eventId: `evt-${payment.referenceNo}`,
      providerRef: payment.billerReference,
      referenceNo: payment.referenceNo,
      status: 'SUCCESS',
    });
    const { ts, sig } = signTopUpCallback(cbPayload);

    // Invalid signature -> 401
    await request(app.getHttpServer())
      .post('/api/v1/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .set('X-TopUpNet-Timestamp', ts)
      .set('X-TopUpNet-Signature', 'a'.repeat(64))
      .send(cbPayload)
      .expect(401);

    // First valid callback -> PROCESSED (COMPLETED)
    const cb1 = await request(app.getHttpServer())
      .post('/api/v1/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .set('X-TopUpNet-Timestamp', ts)
      .set('X-TopUpNet-Signature', sig)
      .send(cbPayload)
      .expect(200);
    expect((cb1.body as { status: string }).status).toBe('PROCESSED');
    expect((cb1.body as { payment: { status: string } }).payment.status).toBe(
      'COMPLETED',
    );

    // Duplicate callback with same eventId -> IGNORED_DUPLICATE
    const cb2 = await request(app.getHttpServer())
      .post('/api/v1/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .set('X-TopUpNet-Timestamp', ts)
      .set('X-TopUpNet-Signature', sig)
      .send(cbPayload)
      .expect(200);
    expect((cb2.body as { status: string }).status).toBe('IGNORED_DUPLICATE');

    // Out-of-order FAILED callback with a new eventId -> IGNORED_TERMINAL, balance unchanged
    const latePayload = JSON.stringify({
      eventId: `evt-late-${payment.referenceNo}`,
      providerRef: payment.billerReference,
      referenceNo: payment.referenceNo,
      status: 'FAILED',
      reason: 'Out of order failure',
    });
    const lateAuth = signTopUpCallback(latePayload);
    const cb3 = await request(app.getHttpServer())
      .post('/api/v1/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .set('X-TopUpNet-Timestamp', lateAuth.ts)
      .set('X-TopUpNet-Signature', lateAuth.sig)
      .send(latePayload)
      .expect(200);
    expect((cb3.body as { status: string }).status).toBe('IGNORED_TERMINAL');

    const wallet = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((wallet.body as { availableBalance: string }).availableBalance).toBe(
      '148.00',
    );
    expect((wallet.body as { heldBalance: string }).heldBalance).toBe('0.00');
  });
});
