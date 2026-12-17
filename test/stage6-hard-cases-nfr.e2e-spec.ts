import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  AccountStatus,
  NotificationChannel,
  NotificationStatus,
  PaymentStatus,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../generated/prisma';
import { seedDatabase } from '../prisma/seed';
import {
  createAquaCoMockApp,
  createDefaultMockFaultState,
  createElectroCoMockApp,
  MockFaultState,
} from '../src/mock-billers/mock-biller-servers';
import { OutboxRelayService } from '../src/modules/messaging/outbox-relay.service';
import { PaymentStatusRequeryService } from '../src/modules/payments/payment-status-requery.service';
import { AppModule } from './../src/app.module';
import { createTestPrismaClient } from './helpers/test-db';

describe('Stage 6 Hard Cases End-to-End & NFR Benchmark (e2e)', () => {
  let app: INestApplication<App>;
  let electroServer: Server;
  let aquaServer: Server;
  let faultState: MockFaultState;
  let jwtService: JwtService;
  let outboxRelay: OutboxRelayService;
  let requeryService: PaymentStatusRequeryService;
  const prisma = createTestPrismaClient();

  beforeAll(async () => {
    faultState = createDefaultMockFaultState();
    const electroSecret = 's6-electro-secret';
    const { app: electroApp } = createElectroCoMockApp(electroSecret, faultState);
    const { app: aquaApp } = createAquaCoMockApp(faultState);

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

    jwtService = moduleFixture.get(JwtService);
    outboxRelay = moduleFixture.get(OutboxRelayService);
    requeryService = moduleFixture.get(PaymentStatusRequeryService);
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([
      new Promise<void>((resolve) => electroServer.close(() => resolve())),
      new Promise<void>((resolve) => aquaServer.close(() => resolve())),
    ]);
    await prisma.$disconnect();
  });

  beforeEach(() => {
    Object.assign(faultState, createDefaultMockFaultState());
  });

  async function createFundedUser(
    role: UserRole,
    prefix: string,
    balance = '500.00',
  ) {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
    const user = await prisma.user.create({
      data: {
        fullName: `${prefix} User`,
        email: `${prefix}-${suffix}@paylink.test`,
        phone: `018${suffix.slice(-8).padStart(8, '0')}`,
        passwordHash: 'hashed-test',
        role,
        verificationLevel: VerificationLevel.VERIFIED,
        accountStatus: AccountStatus.ACTIVE,
      },
    });
    await prisma.wallet.create({
      data: { userId: user.id, currency: 'EGP', status: WalletStatus.ACTIVE },
    });
    const token = await jwtService.signAsync({
      sub: user.id.toString(),
      email: user.email,
      role: user.role,
    });
    if (balance !== '0.00') {
      await request(app.getHttpServer())
        .post('/api/v1/wallets/topups')
        .set('Authorization', `Bearer ${token}`)
        .send({ method: 'CARD_SIMULATED', amount: balance })
        .expect(201);
    }
    return { user, token };
  }

  async function getServiceIds(token: string) {
    const billersRes = await request(app.getHttpServer())
      .get('/api/v1/billers')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const billers = billersRes.body as Array<{
      code: string;
      services: Array<{ id: string }>;
    }>;
    return {
      electroServiceId: billers.find((b) => b.code === 'ELECTROCO')!
        .services[0].id,
      aquaServiceId: billers.find((b) => b.code === 'AQUACO')!.services[0].id,
    };
  }

  it('Hard Case 2 & 3 Full E2E: sends UNKNOWN processing SMS on ElectroCo timeout and clear reason SMS on AquaCo refusal', async () => {
    const { token } = await createFundedUser(
      UserRole.CUSTOMER,
      's6-hc23',
      '500.00',
    );
    const { electroServiceId, aquaServiceId } = await getServiceIds(token);

    // Hard Case 2: ElectroCo delay > 250ms -> UNKNOWN + hold + PAYMENT_UNKNOWN SMS
    faultState.electroCoMode = 'DELAYED_CONFIRM';
    const unknownRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s6-elc-${Date.now()}`)
      .send({
        serviceId: electroServiceId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);
    const unkPay = (unknownRes.body as { payment: { id: string; status: string } })
      .payment;
    expect(unkPay.status).toBe(PaymentStatus.UNKNOWN);

    // Hard Case 3: AquaCo overpayment refusal -> FAILED + release + PAYMENT_FAILED SMS with AQUA_ERR_OVERPAYMENT
    faultState.aquaCoBillAmount = '50.00';
    const failRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s6-aqua-${Date.now()}`)
      .send({
        serviceId: aquaServiceId,
        customerReference: 'WTR-1001',
        inputPayload: { subscriberAccount: 'WTR-1001' },
        amount: '120.00',
      })
      .expect(201);
    const failPay = (failRes.body as { payment: { id: string; status: string } })
      .payment;
    expect(failPay.status).toBe(PaymentStatus.FAILED);

    await outboxRelay.flushPendingEvents();

    const notifRes = await request(app.getHttpServer())
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const notifs = notifRes.body as Array<{
      paymentId: string;
      channel: NotificationChannel;
      templateKey: string;
      status: NotificationStatus;
      body: string;
    }>;

    const unkSms = notifs.find(
      (n) =>
        n.paymentId === unkPay.id && n.channel === NotificationChannel.SMS,
    )!;
    expect(unkSms.templateKey).toBe('PAYMENT_UNKNOWN_SMS');
    expect(unkSms.status).toBe(NotificationStatus.SENT);
    expect(unkSms.body).toContain('still processing');

    const failSms = notifs.find(
      (n) =>
        n.paymentId === failPay.id && n.channel === NotificationChannel.SMS,
    )!;
    expect(failSms.templateKey).toBe('PAYMENT_FAILED_SMS');
    expect(failSms.status).toBe(NotificationStatus.SENT);
    expect(failSms.body).toContain('AQUA_ERR_OVERPAYMENT');
    expect(failSms.body).toContain('released');

    // Re-query after 1m resolves UNKNOWN cleanly
    const finalStatus = await requeryService.requeryPaymentById(
      BigInt(unkPay.id),
      new Date(Date.now() + 65_000),
    );
    expect(finalStatus).toBe(PaymentStatus.COMPLETED);
  });

  it('Hard Case 4 Full HTTP E2E: two simultaneous HTTP payments exceeding wallet balance allow exactly one COMPLETED and one REJECTED', async () => {
    const { token } = await createFundedUser(
      UserRole.CUSTOMER,
      's6-hc4',
      '120.00',
    );
    const { electroServiceId } = await getServiceIds(token);

    const payload = {
      serviceId: electroServiceId,
      customerReference: '87654321',
      inputPayload: { meterNumber: '87654321' },
      amount: '100.00', // total with 2.00 fee = 102.00; only one fits inside 120.00
    };

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `s6-conc-a-${Date.now()}`)
        .send(payload),
      request(app.getHttpServer())
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `s6-conc-b-${Date.now()}`)
        .send(payload),
    ]);

    expect(res1.status).toBe(201);
    expect(res2.status).toBe(201);

    const statuses = [
      (res1.body as { payment: { status: string } }).payment.status,
      (res2.body as { payment: { status: string } }).payment.status,
    ].sort();
    expect(statuses).toEqual([PaymentStatus.COMPLETED, PaymentStatus.REJECTED]);

    const walletRes = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((walletRes.body as { availableBalance: string }).availableBalance).toBe(
      '18.00',
    );
    expect((walletRes.body as { heldBalance: string }).heldBalance).toBe('0.00');
  });

  it('NFR Performance & Concurrency Profile: measures parallel multi-wallet throughput, 10x concurrent idempotency storm, and 100-row reconciliation latency', async () => {
    const support = await createFundedUser(UserRole.SUPPORT, 's6-perf-supp', '0.00');
    const walletUsers = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        createFundedUser(UserRole.CUSTOMER, `s6-perf-${idx}`, '5000.00'),
      ),
    );
    const { electroServiceId } = await getServiceIds(walletUsers[0].token);

    // 1. Concurrent idempotency storm (10 identical requests hitting same user + key)
    const stormKey = `s6-storm-${Date.now()}`;
    const stormStart = performance.now();
    const stormResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app.getHttpServer())
          .post('/api/v1/payments')
          .set('Authorization', `Bearer ${walletUsers[0].token}`)
          .set('Idempotency-Key', stormKey)
          .send({
            serviceId: electroServiceId,
            customerReference: '12345678',
            inputPayload: { meterNumber: '12345678' },
            amount: '20.00',
          }),
      ),
    );
    const stormDurationMs = performance.now() - stormStart;
    expect(stormResponses.every((r) => r.status === 201)).toBe(true);
    const stormRefNos = new Set(
      stormResponses.map(
        (r) => (r.body as { payment: { referenceNo: string } }).payment.referenceNo,
      ),
    );
    expect(stormRefNos.size).toBe(1);

    // 2. Parallel multi-wallet payment throughput measurement (30 payments across 10 wallets)
    const latencies: number[] = [];
    const batchStart = performance.now();
    const jobs = Array.from({ length: 30 }, (_, i) => {
      const actor = walletUsers[i % walletUsers.length];
      return (async () => {
        const t0 = performance.now();
        const r = await request(app.getHttpServer())
          .post('/api/v1/payments')
          .set('Authorization', `Bearer ${actor.token}`)
          .set('Idempotency-Key', `s6-batch-${i}-${Date.now()}`)
          .send({
            serviceId: electroServiceId,
            customerReference: '12345678',
            inputPayload: { meterNumber: '12345678' },
            amount: '25.00',
          });
        latencies.push(performance.now() - t0);
        return r;
      })();
    });
    const batchResults = await Promise.all(jobs);
    const batchTotalMs = performance.now() - batchStart;
    expect(batchResults.every((r) => r.status === 201)).toBe(true);

    latencies.sort((a, b) => a - b);
    const p50Ms = latencies[Math.floor(latencies.length * 0.5)];
    const p95Ms = latencies[Math.floor(latencies.length * 0.95)];
    const throughputPps = (batchResults.length / batchTotalMs) * 1000;

    // 3. Outbox flush latency for the 31 newly completed payments
    const flushStart = performance.now();
    const flushed = await outboxRelay.flushPendingEvents(100);
    const flushDurationMs = performance.now() - flushStart;
    expect(flushed.failed).toBe(0);

    // 4. 100-row CSV reconciliation processing latency
    const today = new Date().toISOString().slice(0, 10);
    const csvLines = ['external_reference,payment_reference,amount,status,settled_at'];
    for (let i = 0; i < 100; i += 1) {
      csvLines.push(`PERF-EXT-${i},PERF-MISS-${i},25.00,SETTLED,${today}T12:00:00Z`);
    }
    const reconStart = performance.now();
    const reconRes = await request(app.getHttpServer())
      .post('/api/v1/reconciliation/settlements')
      .set('Authorization', `Bearer ${support.token}`)
      .send({
        billerCode: 'ELECTROCO',
        fileName: `perf-100-${Date.now()}.csv`,
        format: 'CSV',
        settlementDate: today,
        csvContent: csvLines.join('\n'),
      })
      .expect(201);
    const reconDurationMs = performance.now() - reconStart;
    expect((reconRes.body as { fileStatus: string }).fileStatus).toBe(
      'PROCESSED',
    );

    console.info(
      JSON.stringify({
        benchmark: 'stage6-nfr-e2e',
        storm10DurationMs: Number(stormDurationMs.toFixed(1)),
        paymentsBatchCount: batchResults.length,
        batchTotalMs: Number(batchTotalMs.toFixed(1)),
        throughputPps: Number(throughputPps.toFixed(2)),
        p50LatencyMs: Number(p50Ms.toFixed(1)),
        p95LatencyMs: Number(p95Ms.toFixed(1)),
        outboxFlushPublished: flushed.published,
        outboxFlushMs: Number(flushDurationMs.toFixed(1)),
        recon100RowsMs: Number(reconDurationMs.toFixed(1)),
      }),
    );
  }, 30_000);
});
