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
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { AppModule } from './../src/app.module';
import { createTestPrismaClient } from './helpers/test-db';

describe('Stage 5 Outbox, Notifications & Reconciliation (e2e)', () => {
  let app: INestApplication<App>;
  let electroServer: Server;
  let aquaServer: Server;
  let faultState: MockFaultState;
  let jwtService: JwtService;
  let outboxRelay: OutboxRelayService;
  let notificationsService: NotificationsService;
  const prisma = createTestPrismaClient();

  beforeAll(async () => {
    faultState = createDefaultMockFaultState();
    const electroSecret = 's5-electro-secret';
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
    notificationsService = moduleFixture.get(NotificationsService);
  });

  afterAll(async () => {
    delete process.env.NOTIFICATION_SMS_FAIL;
    await app.close();
    await Promise.all([
      new Promise<void>((resolve) => electroServer.close(() => resolve())),
      new Promise<void>((resolve) => aquaServer.close(() => resolve())),
    ]);
    await prisma.$disconnect();
  });

  beforeEach(() => {
    delete process.env.NOTIFICATION_SMS_FAIL;
    Object.assign(faultState, createDefaultMockFaultState());
  });

  async function createUserWithToken(role: UserRole, prefix: string, balance = '0.00') {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const user = await prisma.user.create({
      data: {
        fullName: `${prefix} User`,
        email: `${prefix}-${suffix}@paylink.test`,
        phone: `012${suffix.slice(-8).padStart(8, '0')}`,
        passwordHash: 'hashed-test',
        role,
        verificationLevel: VerificationLevel.VERIFIED,
        accountStatus: AccountStatus.ACTIVE,
      },
    });
    await prisma.wallet.create({
      data: {
        userId: user.id,
        currency: 'EGP',
        status: WalletStatus.ACTIVE,
      },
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

  it('Hard Case 5: SMS outage never fails completed payment, retries SMS until UNDELIVERED, and supports manual retry', async () => {
    const customer = await createUserWithToken(
      UserRole.CUSTOMER,
      's5-cust',
      '300.00',
    );
    const support = await createUserWithToken(UserRole.SUPPORT, 's5-supp');

    const catalogRes = await request(app.getHttpServer())
      .get('/api/v1/billers')
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    const billers = catalogRes.body as Array<{
      code: string;
      services: Array<{ id: string }>;
    }>;
    const electroServiceId = billers.find((b) => b.code === 'ELECTROCO')!
      .services[0].id;

    // Simulate SMS gateway outage during payment completion
    process.env.NOTIFICATION_SMS_FAIL = 'true';

    const payRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `s5-pay-${Date.now()}`)
      .send({
        serviceId: electroServiceId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);

    const payment = (
      payRes.body as { payment: { id: string; status: string } }
    ).payment;
    expect(payment.status).toBe('COMPLETED');

    await outboxRelay.flushPendingEvents();

    let notifRes = await request(app.getHttpServer())
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    let rows = notifRes.body as Array<{
      id: string;
      paymentId: string;
      channel: NotificationChannel;
      status: NotificationStatus;
      retryCount: number;
    }>;
    const forPayment = rows.filter((r) => r.paymentId === payment.id);
    expect(forPayment).toHaveLength(3); // SMS, EMAIL, PUSH

    const emailRow = forPayment.find((r) => r.channel === NotificationChannel.EMAIL)!;
    const smsRow = forPayment.find((r) => r.channel === NotificationChannel.SMS)!;
    expect(emailRow.status).toBe(NotificationStatus.SENT);
    expect(smsRow.status).toBe(NotificationStatus.RETRYING);

    // Trigger retry exhaustion (#2 and #3 while outage continues)
    const future = new Date(Date.now() + 300_000);
    await notificationsService.processDueRetries(future);
    await notificationsService.processDueRetries(new Date(future.getTime() + 120_000));

    notifRes = await request(app.getHttpServer())
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    rows = notifRes.body as typeof rows;
    const smsAfterOutage = rows.find((r) => r.id === smsRow.id)!;
    expect(smsAfterOutage.status).toBe(NotificationStatus.UNDELIVERED);
    expect(smsAfterOutage.retryCount).toBe(3);

    // Outage ends -> Support manually retries SMS -> SENT
    process.env.NOTIFICATION_SMS_FAIL = 'false';
    const manualRes = await request(app.getHttpServer())
      .post(`/api/v1/notifications/${smsRow.id}/retry`)
      .set('Authorization', `Bearer ${support.token}`)
      .expect(201);
    expect((manualRes.body as { status: string }).status).toBe(
      NotificationStatus.SENT,
    );
  });

  it('Hard Case 7: detects settlement discrepancy for a PayLink FAILED payment listed as SETTLED without modifying wallets or payment status', async () => {
    const customer = await createUserWithToken(
      UserRole.CUSTOMER,
      's5-recon-cust',
      '400.00',
    );
    const support = await createUserWithToken(UserRole.SUPPORT, 's5-recon-supp');

    const catalogRes = await request(app.getHttpServer())
      .get('/api/v1/billers')
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    const billers = catalogRes.body as Array<{
      code: string;
      services: Array<{ id: string }>;
    }>;
    const aquaServiceId = billers.find((b) => b.code === 'AQUACO')!
      .services[0].id;

    // Force AquaCo overpayment refusal -> PayLink marks payment FAILED & releases held funds
    faultState.aquaCoBillAmount = '50.00';
    const failedPayRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `s5-aqua-fail-${Date.now()}`)
      .send({
        serviceId: aquaServiceId,
        customerReference: 'WTR-1001',
        inputPayload: { subscriberAccount: 'WTR-1001' },
        amount: '120.00',
      })
      .expect(201);

    const failedPayment = (
      failedPayRes.body as {
        payment: { id: string; referenceNo: string; status: string };
      }
    ).payment;
    expect(failedPayment.status).toBe('FAILED');

    const today = new Date().toISOString().slice(0, 10);
    const csvContent = [
      'external_reference,payment_reference,amount,status,settled_at',
      `AQUA-DISCREP-${Date.now()},${failedPayment.referenceNo},120.00,SETTLED,${today}T11:00:00Z`,
    ].join('\n');

    const uploadRes = await request(app.getHttpServer())
      .post('/api/v1/reconciliation/settlements')
      .set('Authorization', `Bearer ${support.token}`)
      .send({
        billerCode: 'AQUACO',
        fileName: `aquaco-e2e-${Date.now()}.csv`,
        format: 'CSV',
        settlementDate: today,
        csvContent,
      })
      .expect(201);

    const initialBody = uploadRes.body as {
      settlementId: string;
      outboxEventId: string;
      fileStatus: string;
    };
    expect(['UPLOADED', 'PROCESSED']).toContain(initialBody.fileStatus);

    // Reconciliation runs asynchronously via OutboxRelayService (@Interval + SKIP LOCKED)
    // and ReconciliationConsumer (in-process or RabbitMQ), so poll with a strict bound
    // until the settlement file leaves UPLOADED rather than assuming synchronous completion.
    const pollTimeoutMs = 10_000;
    const pollIntervalMs = 50;
    const deadline = Date.now() + pollTimeoutMs;
    let settledFile = await prisma.settlementFile.findUnique({
      where: { id: BigInt(initialBody.settlementId) },
      include: { reports: true, records: true },
    });
    while (settledFile?.fileStatus === 'UPLOADED' && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
      settledFile = await prisma.settlementFile.findUnique({
        where: { id: BigInt(initialBody.settlementId) },
        include: { reports: true, records: true },
      });
    }

    expect(settledFile).not.toBeNull();
    expect(settledFile!.fileStatus).toBe('PROCESSED');
    expect(settledFile!.reports).toHaveLength(1);
    expect(settledFile!.reports[0].reportStatus).toBe('DISCREPANCY_FOUND');
    expect(
      settledFile!.records.some(
        (d) =>
          d.paymentReference === failedPayment.referenceNo &&
          d.matchStatus === 'STATUS_MISMATCH',
      ),
    ).toBe(true);

    const outboxEvent = await prisma.outboxEvent.findUnique({
      where: { eventId: initialBody.outboxEventId },
    });
    expect(outboxEvent?.publishedAt).not.toBeNull();

    // Fetch report details and discrepancies API
    const reportDetail = await request(app.getHttpServer())
      .get(`/api/v1/reconciliation/reports/${settledFile!.reports[0].id.toString()}`)
      .set('Authorization', `Bearer ${support.token}`)
      .expect(200);
    expect((reportDetail.body as { reportStatus: string }).reportStatus).toBe(
      'DISCREPANCY_FOUND',
    );

    const discList = await request(app.getHttpServer())
      .get('/api/v1/reconciliation/discrepancies')
      .set('Authorization', `Bearer ${support.token}`)
      .expect(200);
    expect(
      (discList.body as Array<{ paymentReference: string }>).some(
        (d) => d.paymentReference === failedPayment.referenceNo,
      ),
    ).toBe(true);

    // Verify customer wallet & FAILED payment state were NOT modified by reconciliation
    const walletRes = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${customer.token}`)
      .expect(200);
    expect((walletRes.body as { availableBalance: string }).availableBalance).toBe(
      '400.00',
    );

    const paymentAfter = await prisma.payment.findUnique({
      where: { id: BigInt(failedPayment.id) },
    });
    expect(paymentAfter?.status).toBe('FAILED');
  });
});
