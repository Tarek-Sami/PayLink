import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  AccountStatus,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../generated/prisma';
import { seedDatabase } from '../prisma/seed';
import { createElectroCoMockApp } from '../src/mock-billers/mock-biller-servers';
import { AppModule } from './../src/app.module';
import { createTestPrismaClient } from './helpers/test-db';

describe('Stage 3 Business APIs & RBAC (e2e)', () => {
  let app: INestApplication<App>;
  let mockElectroServer: Server;
  const prisma = createTestPrismaClient();
  let jwtService: JwtService;

  beforeAll(async () => {
    const electroSecret =
      process.env.ELECTROCO_V2_SECRET ?? 'dev-electroco-v2-secret';
    const { app: electroApp } = createElectroCoMockApp(electroSecret);
    await new Promise<void>((resolve) => {
      mockElectroServer = electroApp.listen(0, '127.0.0.1', () => {
        const addr = mockElectroServer.address() as AddressInfo;
        process.env.ELECTROCO_BASE_URL = `http://127.0.0.1:${addr.port}`;
        process.env.ELECTROCO_API_VERSION = 'v2';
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

    const swaggerConfig = new DocumentBuilder()
      .setTitle('PayLink API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);

    await app.init();
    jwtService = moduleFixture.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve) => mockElectroServer.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function createUserToken(role: UserRole, prefix: string) {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const email = `${prefix}-${suffix}@paylink.test`;
    const phone = `015${suffix.slice(-8).padStart(8, '0')}`;
    const user = await prisma.user.create({
      data: {
        fullName: `${prefix} User`,
        email,
        phone,
        passwordHash: 'hashed-test',
        role,
        verificationLevel: VerificationLevel.BASIC,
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
    return { user, token };
  }

  it('executes wallet top-up, catalog, fee preview, inquiry, idempotent payment, agent commission, refund, RBAC, and OpenAPI', async () => {
    // Verify OpenAPI JSON endpoint exposes documented Stage 3 paths
    const docsRes = await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200);
    const paths = (docsRes.body as { paths: Record<string, unknown> }).paths;
    expect(paths['/api/v1/payments']).toBeDefined();
    expect(paths['/api/v1/wallets/topups']).toBeDefined();
    expect(paths['/api/v1/admin/stats/daily']).toBeDefined();

    // Register customer
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const custEmail = `cust-${suffix}@paylink.test`;
    const custPhone = `010${suffix.slice(-8).padStart(8, '0')}`;
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        fullName: 'Stage3 Customer',
        email: custEmail,
        phone: custPhone,
        password: 'Password123!',
      })
      .expect(201);
    const customerToken = (regRes.body as { accessToken: string }).accessToken;
    const customerId = (regRes.body as { user: { id: string } }).user.id;

    // Customer top-up 500 EGP
    await request(app.getHttpServer())
      .post('/api/v1/wallets/topups')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ method: 'CARD_SIMULATED', amount: '500.00' })
      .expect(201);

    // List active billers -> ElectroCo electricity service
    const billersRes = await request(app.getHttpServer())
      .get('/api/v1/billers')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    const billers = billersRes.body as Array<{
      code: string;
      services: Array<{ id: string; code: string }>;
    }>;
    const electro = billers.find((b) => b.code === 'ELECTROCO')!;
    const serviceId = electro.services[0].id;

    // Fee preview (default seeded fee = 2.00)
    const feeRes = await request(app.getHttpServer())
      .get(`/api/v1/fees/calculate?serviceId=${serviceId}&amount=100.00`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect((feeRes.body as { fee: string; total: string }).fee).toBe('2.00');
    expect((feeRes.body as { total: string }).total).toBe('102.00');

    // Inquiry
    const inqRes = await request(app.getHttpServer())
      .post('/api/v1/inquiries')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        serviceId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);
    const inquiryId = (inqRes.body as { inquiryId: string }).inquiryId;

    // Idempotent payment (sent twice with same Idempotency-Key)
    const idemKey = `e2e-pay-${suffix}`;
    const pay1 = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        serviceId,
        inquiryId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);

    const pay2 = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        serviceId,
        inquiryId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '100.00',
      })
      .expect(201);

    const refNo = (pay1.body as { payment: { referenceNo: string; status: string } })
      .payment.referenceNo;
    expect((pay1.body as { duplicate: boolean }).duplicate).toBe(false);
    expect((pay2.body as { duplicate: boolean }).duplicate).toBe(true);
    expect((pay1.body as { payment: { status: string } }).payment.status).toBe(
      'COMPLETED',
    );

    // Wallet balance should be 500 - 102 = 398.00
    const walletRes = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(
      (walletRes.body as { availableBalance: string }).availableBalance,
    ).toBe('398.00');

    // Agent makes payment for customer -> earns 40% of 2.00 fee = 0.80
    const { token: agentToken } = await createUserToken(UserRole.AGENT, 'agent');
    await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${agentToken}`)
      .set('Idempotency-Key', `agent-pay-${suffix}`)
      .send({
        serviceId,
        customerId,
        customerReference: '12345678',
        inputPayload: { meterNumber: '12345678' },
        amount: '50.00',
      })
      .expect(201);

    const agentWallet = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(200);
    expect(
      (agentWallet.body as { availableBalance: string }).availableBalance,
    ).toBe('0.80');

    // Customer requests refund on COMPLETED payment
    const refundReqRes = await request(app.getHttpServer())
      .post(`/api/v1/payments/${refNo}/refund-requests`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Duplicate external bill issue' })
      .expect(201);
    const refundId = (refundReqRes.body as { id: string }).id;

    // Customer forbidden from approving own refund (403)
    await request(app.getHttpServer())
      .patch(`/api/v1/refund-requests/${refundId}/review`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ decision: 'APPROVE' })
      .expect(403);

    // Support approves refund -> 200, payment transitions COMPLETED -> REFUNDED
    const { token: supportToken } = await createUserToken(
      UserRole.SUPPORT,
      'support',
    );
    const reviewRes = await request(app.getHttpServer())
      .patch(`/api/v1/refund-requests/${refundId}/review`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ decision: 'APPROVE', note: 'Approved by support' })
      .expect(200);
    expect((reviewRes.body as { status: string }).status).toBe('PROCESSED');

    // Duplicate refund review returns 409 Conflict
    await request(app.getHttpServer())
      .patch(`/api/v1/refund-requests/${refundId}/review`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ decision: 'APPROVE' })
      .expect(409);

    // Admin daily stats RBAC check (403 for customer, 200 for admin)
    await request(app.getHttpServer())
      .get('/api/v1/admin/stats/daily')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    const { token: adminToken } = await createUserToken(UserRole.ADMIN, 'admin');
    const statsRes = await request(app.getHttpServer())
      .get('/api/v1/admin/stats/daily')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(
      (statsRes.body as { totalPayments: number }).totalPayments,
    ).toBeGreaterThanOrEqual(2);
  });
});
