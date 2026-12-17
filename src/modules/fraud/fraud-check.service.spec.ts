import { jest } from '@jest/globals';
import { AccountStatus, Prisma, VerificationLevel } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FraudCheckService } from './fraud-check.service';

describe('FraudCheckService (Chain of Responsibility)', () => {
  const basePolicy = {
    verificationLevel: VerificationLevel.BASIC,
    dailyLimit: new Prisma.Decimal('2000.00'),
    minPayment: new Prisma.Decimal('5.00'),
    maxPayment: new Prisma.Decimal('1000.00'),
    velocityLimit: 5,
    velocityWindowSec: 60,
    blockDurationSec: 600,
  };

  it('short-circuits on AccountBlockedHandler before checking velocity or limits', async () => {
    const countMock = jest.fn();
    const aggregateMock = jest.fn();
    const findUnique = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 1n,
      accountStatus: AccountStatus.BLOCKED,
      blockedUntil: new Date(Date.now() + 60_000),
      blockReason: 'Manual support block',
      policy: basePolicy,
    });

    const service = new FraudCheckService(
      {
        user: { findUnique },
        payment: { count: countMock, aggregate: aggregateMock },
      } as unknown as PrismaService,
      {} as AuditService,
    );

    const res = await service.evaluate({
      userId: 1n,
      amount: Money.of('100.00'),
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('ACCOUNT_BLOCKED');
    expect(countMock).not.toHaveBeenCalled();
    expect(aggregateMock).not.toHaveBeenCalled();
  });

  it('blocks account for 10 minutes on >5 attempts in 60 seconds and stops before limit checks', async () => {
    const userUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const countMock = jest.fn<() => Promise<number>>().mockResolvedValue(5);
    const aggregateMock = jest.fn();
    const recordMock = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const service = new FraudCheckService(
      {
        user: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 2n,
            accountStatus: AccountStatus.ACTIVE,
            blockedUntil: null,
            policy: basePolicy,
          }),
          update: userUpdate,
        },
        payment: { count: countMock, aggregate: aggregateMock },
      } as unknown as PrismaService,
      { record: recordMock } as unknown as AuditService,
    );

    const now = new Date('2026-12-15T12:00:00Z');
    const res = await service.evaluate({
      userId: 2n,
      amount: Money.of('50.00'),
      now,
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('VELOCITY_EXCEEDED');
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: 2n },
      data: expect.objectContaining({
        accountStatus: AccountStatus.BLOCKED,
        blockedUntil: new Date('2026-12-15T12:10:00Z'),
      }),
    });
    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(aggregateMock).not.toHaveBeenCalled();
  });

  it('rejects single-payment and daily limit violations with clear reasons', async () => {
    const service = new FraudCheckService(
      {
        user: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 3n,
            accountStatus: AccountStatus.ACTIVE,
            blockedUntil: null,
            policy: basePolicy,
          }),
        },
        payment: {
          count: jest.fn<() => Promise<number>>().mockResolvedValue(1),
          aggregate: jest
            .fn<() => Promise<unknown>>()
            .mockResolvedValue({ _sum: { amount: new Prisma.Decimal('1500.00') } }),
        },
      } as unknown as PrismaService,
      {} as AuditService,
    );

    const singleExceeded = await service.evaluate({
      userId: 3n,
      amount: Money.of('1200.00'),
    });
    expect(singleExceeded.allowed).toBe(false);
    expect(singleExceeded.code).toBe('SINGLE_LIMIT_EXCEEDED');

    const dailyExceeded = await service.evaluate({
      userId: 3n,
      amount: Money.of('600.00'), // 1500 + 600 > 2000
    });
    expect(dailyExceeded.allowed).toBe(false);
    expect(dailyExceeded.code).toBe('DAILY_LIMIT_EXCEEDED');
  });

  it('allows payment when all chain handlers pass', async () => {
    const service = new FraudCheckService(
      {
        user: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 4n,
            accountStatus: AccountStatus.ACTIVE,
            blockedUntil: null,
            policy: basePolicy,
          }),
        },
        payment: {
          count: jest.fn<() => Promise<number>>().mockResolvedValue(2),
          aggregate: jest
            .fn<() => Promise<unknown>>()
            .mockResolvedValue({ _sum: { amount: new Prisma.Decimal('400.00') } }),
        },
      } as unknown as PrismaService,
      {} as AuditService,
    );

    const res = await service.evaluate({
      userId: 4n,
      amount: Money.of('300.00'),
    });
    expect(res).toEqual({ allowed: true });
  });

  it('updates payment policy limits at runtime with validation and audit record', async () => {
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const prismaMock = {
      paymentPolicy: {
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(basePolicy),
        update: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          ...basePolicy,
          dailyLimit: new Prisma.Decimal('5000.00'),
        }),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prismaMock)),
    } as unknown as PrismaService;

    const service = new FraudCheckService(prismaMock, {
      record: recordMock,
    } as unknown as AuditService);

    const updated = await service.updatePolicy(VerificationLevel.BASIC, 1n, {
      dailyLimit: '5000.00',
    });
    expect(updated.dailyLimit).toBe('5000.00');
    expect(recordMock).toHaveBeenCalledTimes(1);
  });
});
