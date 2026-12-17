import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { createTestPrismaClient } from './helpers/test-db';

describe('Authentication (e2e)', () => {
  let app: INestApplication<App>;
  const prisma = createTestPrismaClient();

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.paymentPolicy.upsert({
      where: { verificationLevel: 'BASIC' },
      update: {},
      create: {
        verificationLevel: 'BASIC',
        dailyLimit: '2000.00',
        minPayment: '5.00',
        maxPayment: '1000.00',
        velocityLimit: 5,
        velocityWindowSec: 60,
        blockDurationSec: 600,
      },
    });
  });

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('registers, rejects unauthenticated /me with 401, authenticates /me, and logs in', async () => {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const email = `e2e-${suffix}@paylink.test`;
    const phone = `012${suffix.slice(-8).padStart(8, '0')}`;

    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        fullName: 'E2E User',
        email,
        phone,
        password: 'Password123!',
      })
      .expect(201);

    const token = (regRes.body as { accessToken: string }).accessToken;
    expect(token).toBeTruthy();

    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);

    const meRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect((meRes.body as { email: string; role: string }).email).toBe(email);
    expect((meRes.body as { role: string }).role).toBe('CUSTOMER');

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'Password123!' })
      .expect(200);

    expect((loginRes.body as { accessToken: string }).accessToken).toBeTruthy();
  });
});
