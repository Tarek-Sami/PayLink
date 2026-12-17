import { jest } from '@jest/globals';
import { ForbiddenException } from '@nestjs/common';
import {
  AccountStatus,
  TopUpMethod,
  UserRole,
  VerificationLevel,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AccountsService } from './accounts.service';
import { WalletService } from './wallet.service';

describe('AccountsService', () => {
  it('upgrades BASIC user to VERIFIED and writes an audit record', async () => {
    const findUnique = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 1n,
      verificationLevel: VerificationLevel.BASIC,
    });
    const update = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 1n,
      verificationLevel: VerificationLevel.VERIFIED,
    });
    const recordMock = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      user: { findUnique },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({ user: { update } }),
      ),
    } as unknown as PrismaService;
    const auditMock = { record: recordMock } as unknown as AuditService;
    const service = new AccountsService(
      prismaMock,
      auditMock,
      {} as WalletService,
    );

    const result = await service.upgradeVerification(1n, {
      verificationLevel: VerificationLevel.VERIFIED,
    });

    expect(result.verificationLevel).toBe(VerificationLevel.VERIFIED);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('forbids non-agents from performing AGENT_CASH top-ups', async () => {
    const service = new AccountsService(
      {} as PrismaService,
      {} as AuditService,
      {} as WalletService,
    );

    await expect(
      service.topUpWallet(1n, UserRole.CUSTOMER, {
        method: TopUpMethod.AGENT_CASH,
        amount: '100.00',
        targetUserId: '2',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks and unblocks accounts with audit entries', async () => {
    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: 5n, accountStatus: AccountStatus.ACTIVE });
    const update = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({
        id: 5n,
        accountStatus: AccountStatus.BLOCKED,
        blockedUntil: null,
        blockReason: 'Fraud review',
      })
      .mockResolvedValueOnce({
        id: 5n,
        accountStatus: AccountStatus.ACTIVE,
      });
    const recordMock = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      user: { findUnique },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({ user: { update } }),
      ),
    } as unknown as PrismaService;
    const service = new AccountsService(
      prismaMock,
      { record: recordMock } as unknown as AuditService,
      {} as WalletService,
    );

    const blocked = await service.blockAccount(5n, 99n, {
      reason: 'Fraud review',
    });
    expect(blocked.accountStatus).toBe(AccountStatus.BLOCKED);

    const unblocked = await service.unblockAccount(5n, 99n, {
      reason: 'Cleared',
    });
    expect(unblocked.accountStatus).toBe(AccountStatus.ACTIVE);
    expect(recordMock).toHaveBeenCalledTimes(2);
  });

  it('delegates wallet topUp for customer card top-ups', async () => {
    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: 12n, userId: 3n });
    const topUpMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      walletId: 12n,
      currency: 'EGP',
      availableBalance: Money.of('250.00'),
      heldBalance: Money.zero(),
    });

    const service = new AccountsService(
      { wallet: { findUnique } } as unknown as PrismaService,
      {} as AuditService,
      { topUp: topUpMock } as unknown as WalletService,
    );

    const res = await service.topUpWallet(3n, UserRole.CUSTOMER, {
      method: TopUpMethod.CARD_SIMULATED,
      amount: '250.00',
      externalReference: 'CARD-1',
    });

    expect(res.availableBalance).toBe('250.00');
    expect(topUpMock).toHaveBeenCalledTimes(1);
  });
});
