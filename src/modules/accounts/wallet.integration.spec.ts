import {
  AccountStatus,
  HoldStatus,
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
import {
  InsufficientWalletBalanceException,
  WalletService,
} from './wallet.service';

describe('WalletService (PostgreSQL Integration & Concurrency)', () => {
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
      where: { code: 'TEST_ELECTRO' },
      update: {},
      create: {
        code: 'TEST_ELECTRO',
        name: 'Test ElectroCo',
        protocol: 'REST_JSON',
      },
    });
    const service = await rawPrisma.billerService.upsert({
      where: {
        billerId_code: { billerId: biller.id, code: 'TEST_BILL' },
      },
      update: {},
      create: {
        billerId: biller.id,
        code: 'TEST_BILL',
        name: 'Test Bill',
        minAmount: new Prisma.Decimal('5.00'),
        maxAmount: new Prisma.Decimal('5000.00'),
      },
    });
    serviceId = service.id;
  });

  afterAll(async () => {
    await rawPrisma.$disconnect();
  });

  async function createUserWithWallet(initialBalance?: string) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await rawPrisma.user.create({
      data: {
        fullName: 'Wallet Test User',
        email: `wallet-${suffix}@paylink.test`,
        phone: `010${Math.floor(10000000 + Math.random() * 89999999)}`,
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
    if (initialBalance) {
      await walletService.topUp({
        walletId: wallet.id,
        initiatedById: user.id,
        method: TopUpMethod.CARD_SIMULATED,
        amount: Money.of(initialBalance),
        externalReference: `TOP-${suffix}`,
      });
    }
    return { user, wallet };
  }

  async function createPaymentRecord(userId: bigint, amount: string) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return rawPrisma.payment.create({
      data: {
        referenceNo: `PAY-${suffix}`,
        userId,
        serviceId,
        idempotencyKey: `IDEM-${suffix}`,
        requestHash: `HASH-${suffix}`,
        customerReference: '123456',
        amount: new Prisma.Decimal(amount),
        fee: new Prisma.Decimal('0.00'),
        total: new Prisma.Decimal(amount),
        status: PaymentStatus.INITIATED,
      },
    });
  }

  it('topUp -> hold -> capture updates ledger and wallet balances atomically', async () => {
    const { user, wallet } = await createUserWithWallet('200.00');
    const payment = await createPaymentRecord(user.id, '75.00');

    await walletService.holdFunds({
      walletId: wallet.id,
      paymentId: payment.id,
      amount: Money.of('75.00'),
      actorUserId: user.id,
    });

    let summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('125.00');
    expect(summary.heldBalance).toBe('75.00');

    await walletService.captureHold({
      paymentId: payment.id,
      actorUserId: user.id,
    });

    summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('125.00');
    expect(summary.heldBalance).toBe('0.00');

    const hold = await rawPrisma.paymentHold.findUnique({
      where: { paymentId: payment.id },
    });
    expect(hold?.status).toBe(HoldStatus.CAPTURED);

    const ledger = await walletService.getLedgerHistory(user.id);
    expect(ledger).toHaveLength(4); // 1 topup + 2 hold + 1 capture
  });

  it('hold -> release returns funds cleanly to available balance', async () => {
    const { user, wallet } = await createUserWithWallet('150.00');
    const payment = await createPaymentRecord(user.id, '60.00');

    await walletService.holdFunds({
      walletId: wallet.id,
      paymentId: payment.id,
      amount: Money.of('60.00'),
      actorUserId: user.id,
    });
    await walletService.releaseHold({
      paymentId: payment.id,
      actorUserId: user.id,
      reason: 'Biller refused',
    });

    const summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('150.00');
    expect(summary.heldBalance).toBe('0.00');

    const hold = await rawPrisma.paymentHold.findUnique({
      where: { paymentId: payment.id },
    });
    expect(hold?.status).toBe(HoldStatus.RELEASED);
  });

  it('Hard Case 4: concurrent wallet holds allow only one to succeed and never produce negative balance', async () => {
    const { user, wallet } = await createUserWithWallet('100.00');
    const payment1 = await createPaymentRecord(user.id, '80.00');
    const payment2 = await createPaymentRecord(user.id, '80.00');

    const results = await Promise.allSettled([
      walletService.holdFunds({
        walletId: wallet.id,
        paymentId: payment1.id,
        amount: Money.of('80.00'),
        actorUserId: user.id,
      }),
      walletService.holdFunds({
        walletId: wallet.id,
        paymentId: payment2.id,
        amount: Money.of('80.00'),
        actorUserId: user.id,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      InsufficientWalletBalanceException,
    );

    const summary = await walletService.getWalletSummary(user.id);
    expect(summary.availableBalance).toBe('20.00');
    expect(summary.heldBalance).toBe('80.00');
  });

  it('enforces PostgreSQL partial unique index against duplicate ledger postings', async () => {
    const { user, wallet } = await createUserWithWallet('100.00');
    const payment = await createPaymentRecord(user.id, '30.00');

    await walletService.holdFunds({
      walletId: wallet.id,
      paymentId: payment.id,
      amount: Money.of('30.00'),
      actorUserId: user.id,
    });

    // Attempting a second HOLD_RESERVE on AVAILABLE for the same payment must fail at DB level
    await expect(
      rawPrisma.ledgerEntry.create({
        data: {
          walletId: wallet.id,
          paymentId: payment.id,
          entryType: 'HOLD_RESERVE',
          balanceType: 'AVAILABLE',
          amount: new Prisma.Decimal('-30.00'),
          balanceAfter: new Prisma.Decimal('40.00'),
          reference: `DUP-REF-${Date.now()}`,
        },
      }),
    ).rejects.toThrow();
  });

  it('credits refund and agent commission with DB-level duplicate protection', async () => {
    const { user: customer, wallet: customerWallet } =
      await createUserWithWallet('200.00');
    const { user: agent, wallet: agentWallet } = await createUserWithWallet();
    const payment = await createPaymentRecord(customer.id, '100.00');

    await walletService.holdFunds({
      walletId: customerWallet.id,
      paymentId: payment.id,
      amount: Money.of('100.00'),
      actorUserId: customer.id,
    });
    await walletService.captureHold({
      paymentId: payment.id,
      actorUserId: customer.id,
    });

    await walletService.creditCommission({
      agentWalletId: agentWallet.id,
      paymentId: payment.id,
      amount: Money.of('4.00'),
      actorUserId: agent.id,
    });

    const agentSummary = await walletService.getWalletSummary(agent.id);
    expect(agentSummary.availableBalance).toBe('4.00');

    const refund = await rawPrisma.refundRequest.create({
      data: {
        paymentId: payment.id,
        customerId: customer.id,
        reviewedById: agent.id,
        amount: new Prisma.Decimal('100.00'),
        reason: 'Customer requested refund',
        status: 'APPROVED',
      },
    });

    await walletService.creditRefund({
      walletId: customerWallet.id,
      refundId: refund.id,
      paymentId: payment.id,
      amount: Money.of('100.00'),
      actorUserId: agent.id,
    });

    const customerSummary = await walletService.getWalletSummary(customer.id);
    expect(customerSummary.availableBalance).toBe('200.00');

    // Duplicate active/processed refund on the same payment must fail uq_refund_active_per_payment
    await expect(
      rawPrisma.refundRequest.create({
        data: {
          paymentId: payment.id,
          customerId: customer.id,
          amount: new Prisma.Decimal('100.00'),
          reason: 'Duplicate refund attempt',
          status: 'PENDING',
        },
      }),
    ).rejects.toThrow();
  });

  it('enforces concurrent non-negative hold and capture parity via atomic CTEs', async () => {
    const { user } = await createUserWithWallet('100.00');
    const p1 = await createPaymentRecord(user.id, '80.00');
    const p2 = await createPaymentRecord(user.id, '80.00');

    const results = await Promise.allSettled([
      walletService.holdFundsAtomicForUser({
        userId: user.id,
        paymentId: p1.id,
        amount: Money.of('80.00'),
        actorUserId: user.id,
      }),
      walletService.holdFundsAtomicForUser({
        userId: user.id,
        paymentId: p2.id,
        amount: Money.of('80.00'),
        actorUserId: user.id,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(
      InsufficientWalletBalanceException,
    );

    const winnerPaymentId =
      results[0].status === 'fulfilled' ? p1.id : p2.id;
    const captured = await walletService.captureHoldAtomic({
      paymentId: winnerPaymentId,
      actorUserId: user.id,
    });
    expect(captured.availableBalance.toString()).toBe('20.00');
    expect(captured.heldBalance.toString()).toBe('0.00');

    const ledgerEntries = await walletService.getLedgerHistory(user.id);
    expect(ledgerEntries).toHaveLength(4); // TOPUP_CREDIT + HOLD_RESERVE (x2) + CHARGE_CAPTURE
  });
});
