import {
  AccountStatus,
  PaymentStatus,
  Prisma,
  TopUpMethod,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../../../generated/prisma';
import { createTestPrismaClient } from '../../../test/helpers/test-db';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import {
  IdempotencyConflictException,
  IdempotentPaymentService,
} from './idempotent-payment.service';

describe('IdempotentPaymentService (PostgreSQL Integration)', () => {
  const rawPrisma = createTestPrismaClient();
  const prismaService = rawPrisma as unknown as PrismaService;
  prismaService.runInTransaction = <T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> =>
    rawPrisma.$transaction(fn, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });

  const auditService = new AuditService(prismaService);
  const walletService = new WalletService(prismaService, auditService);
  const stateMachine = new PaymentStateMachine();
  const paymentService = new IdempotentPaymentService(
    prismaService,
    walletService,
    stateMachine,
    auditService,
  );

  let serviceId: bigint;

  beforeAll(async () => {
    await rawPrisma.$connect();
    await rawPrisma.paymentPolicy.upsert({
      where: { verificationLevel: VerificationLevel.BASIC },
      update: {},
      create: {
        verificationLevel: VerificationLevel.BASIC,
        dailyLimit: new Prisma.Decimal('2000.00'),
        minPayment: new Prisma.Decimal('5.00'),
        maxPayment: new Prisma.Decimal('1000.00'),
        velocityLimit: 5,
        velocityWindowSec: 60,
        blockDurationSec: 600,
      },
    });
    const biller = await rawPrisma.biller.upsert({
      where: { code: 'TEST_IDEM_BILLER' },
      update: {},
      create: {
        code: 'TEST_IDEM_BILLER',
        name: 'Idempotency Test Biller',
        protocol: 'REST_JSON',
      },
    });
    const service = await rawPrisma.billerService.upsert({
      where: {
        billerId_code: { billerId: biller.id, code: 'TEST_IDEM_SVC' },
      },
      update: {},
      create: {
        billerId: biller.id,
        code: 'TEST_IDEM_SVC',
        name: 'Idempotency Test Service',
        minAmount: new Prisma.Decimal('5.00'),
        maxAmount: new Prisma.Decimal('5000.00'),
      },
    });
    serviceId = service.id;
  });

  afterAll(async () => {
    await rawPrisma.$disconnect();
  });

  async function createCustomerWithBalance(balance: string) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await rawPrisma.user.create({
      data: {
        fullName: 'Idem Customer',
        email: `idem-${suffix}@paylink.test`,
        phone: `011${Math.floor(10000000 + Math.random() * 89999999)}`,
        passwordHash: 'hashed',
        role: UserRole.CUSTOMER,
        verificationLevel: VerificationLevel.BASIC,
        accountStatus: AccountStatus.ACTIVE,
      },
    });
    const wallet = await rawPrisma.wallet.create({
      data: {
        userId: user.id,
        currency: 'EGP',
        status: WalletStatus.ACTIVE,
      },
    });
    await walletService.topUp({
      walletId: wallet.id,
      initiatedById: user.id,
      method: TopUpMethod.CARD_SIMULATED,
      amount: Money.of(balance),
      externalReference: `IDEM-TOP-${suffix}`,
    });
    return { user, wallet };
  }

  it('Hard Case 1: repeated request with same key and same payload returns original payment and charges once', async () => {
    const { user } = await createCustomerWithBalance('300.00');
    const key = `hc1-${Date.now()}`;

    const first = await paymentService.initiatePayment({
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-001',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    });

    const second = await paymentService.initiatePayment({
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-001',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.payment.id).toBe(first.payment.id);
    expect(second.payment.status).toBe(PaymentStatus.FUNDS_HELD);

    const payments = await rawPrisma.payment.findMany({
      where: { userId: user.id, idempotencyKey: key },
    });
    expect(payments).toHaveLength(1);

    const summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('198.00');
    expect(summary.heldBalance).toBe('102.00');
  });

  it('rejects repeated request with same key but different payload with 409 Conflict', async () => {
    const { user } = await createCustomerWithBalance('300.00');
    const key = `conflict-${Date.now()}`;

    await paymentService.initiatePayment({
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-001',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    });

    await expect(
      paymentService.initiatePayment({
        userId: user.id,
        serviceId,
        idempotencyKey: key,
        customerReference: 'MTR-001',
        amount: Money.of('150.00'),
        fee: Money.of('2.00'),
      }),
    ).rejects.toThrow(IdempotencyConflictException);
  });

  it('handles two simultaneous requests with the same key via DB unique constraint and returns same original payment', async () => {
    const { user } = await createCustomerWithBalance('500.00');
    const key = `race-${Date.now()}`;

    const payload = {
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-RACE',
      amount: Money.of('120.00'),
      fee: Money.of('3.00'),
    };

    const [r1, r2] = await Promise.all([
      paymentService.initiatePayment(payload),
      paymentService.initiatePayment(payload),
    ]);

    expect(r1.payment.id).toBe(r2.payment.id);
    expect([r1.duplicate, r2.duplicate].filter((d) => !d)).toHaveLength(1);
    expect([r1.duplicate, r2.duplicate].filter(Boolean)).toHaveLength(1);

    const payments = await rawPrisma.payment.findMany({
      where: { userId: user.id, idempotencyKey: key },
    });
    expect(payments).toHaveLength(1);

    const summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('377.00');
    expect(summary.heldBalance).toBe('123.00');
  });

  it('persists REJECTED payment when balance is insufficient and returns same REJECTED payment on retry', async () => {
    const { user } = await createCustomerWithBalance('20.00');
    const key = `reject-${Date.now()}`;

    const first = await paymentService.initiatePayment({
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-LOW',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    });

    expect(first.duplicate).toBe(false);
    expect(first.payment.status).toBe(PaymentStatus.REJECTED);

    const second = await paymentService.initiatePayment({
      userId: user.id,
      serviceId,
      idempotencyKey: key,
      customerReference: 'MTR-LOW',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    });

    expect(second.duplicate).toBe(true);
    expect(second.payment.id).toBe(first.payment.id);
    expect(second.payment.status).toBe(PaymentStatus.REJECTED);
  });
});
