import { jest } from '@jest/globals';
import {
  BalanceType,
  LedgerEntryType,
  Prisma,
  TopUpMethod,
  WalletStatus,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  InsufficientWalletBalanceException,
  WalletService,
} from './wallet.service';

describe('WalletService (Unit)', () => {
  it('throws InsufficientWalletBalanceException when available balance is below hold amount', async () => {
    const queryRaw = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
      {
        id: 1n,
        user_id: 10n,
        currency: 'EGP',
        status: WalletStatus.ACTIVE,
        available_balance: new Prisma.Decimal('50.00'),
        held_balance: new Prisma.Decimal('0.00'),
      },
    ]);
    const ledgerCreate = jest.fn();

    const prismaMock = {
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $queryRaw: queryRaw,
          ledgerEntry: { create: ledgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const auditMock = {
      record: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    } as unknown as AuditService;

    const service = new WalletService(prismaMock, auditMock);
    await expect(
      service.holdFunds({
        walletId: 1n,
        paymentId: 99n,
        amount: Money.of('100.00'),
        actorUserId: 10n,
      }),
    ).rejects.toThrow(InsufficientWalletBalanceException);

    expect(ledgerCreate).not.toHaveBeenCalled();
  });

  it('creates HOLD_RESERVE double-entry postings for AVAILABLE and HELD balances', async () => {
    const queryRaw = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
      {
        id: 1n,
        user_id: 10n,
        currency: 'EGP',
        status: WalletStatus.ACTIVE,
        available_balance: new Prisma.Decimal('200.00'),
        held_balance: new Prisma.Decimal('10.00'),
      },
    ]);
    const walletUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 1n,
      availableBalance: new Prisma.Decimal('150.00'),
      heldBalance: new Prisma.Decimal('60.00'),
    });
    const holdCreate = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: 5n });
    const ledgerCreate = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: 1n });
    const recordMock = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $queryRaw: queryRaw,
          wallet: { update: walletUpdate },
          paymentHold: { create: holdCreate },
          ledgerEntry: { create: ledgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const auditMock = { record: recordMock } as unknown as AuditService;

    const service = new WalletService(prismaMock, auditMock);
    const res = await service.holdFunds({
      walletId: 1n,
      paymentId: 42n,
      amount: Money.of('50.00'),
      actorUserId: 10n,
    });

    expect(res.availableBalance.toString()).toBe('150.00');
    expect(res.heldBalance.toString()).toBe('60.00');
    expect(ledgerCreate).toHaveBeenCalledTimes(2);
    expect(ledgerCreate).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        entryType: LedgerEntryType.HOLD_RESERVE,
        balanceType: BalanceType.AVAILABLE,
        amount: new Prisma.Decimal('-50.00'),
        balanceAfter: new Prisma.Decimal('150.00'),
      }),
    });
    expect(ledgerCreate).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        entryType: LedgerEntryType.HOLD_RESERVE,
        balanceType: BalanceType.HELD,
        amount: new Prisma.Decimal('50.00'),
        balanceAfter: new Prisma.Decimal('60.00'),
      }),
    });
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('rejects non-positive top-up amounts', async () => {
    const service = new WalletService(
      {} as PrismaService,
      {} as AuditService,
    );
    await expect(
      service.topUp({
        walletId: 1n,
        initiatedById: 10n,
        method: TopUpMethod.CARD_SIMULATED,
        amount: Money.zero(),
        externalReference: 'TOP-ZERO',
      }),
    ).rejects.toThrow('Top-up amount must be positive');
  });
});
