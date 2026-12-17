import { jest } from '@jest/globals';
import { PaymentStatus, Prisma } from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { CommissionService } from './commission.service';

describe('CommissionService (TDD)', () => {
  it('calculates 40% of the service fee using exact Decimal rounding', () => {
    const service = new CommissionService(
      {} as PrismaService,
      {} as WalletService,
    );
    expect(service.calculateAgentCommission(Money.of('10.00')).toString()).toBe(
      '4.00',
    );
    expect(service.calculateAgentCommission(Money.of('3.14')).toString()).toBe(
      '1.26',
    );
  });

  it('does not create commission for unsuccessful or customer-only payments', async () => {
    const commissionCreate = jest.fn();
    const creditCommission = jest.fn();

    const findPayment = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({
        id: 1n,
        status: PaymentStatus.FAILED,
        agentId: 20n,
        fee: new Prisma.Decimal('10.00'),
      })
      .mockResolvedValueOnce({
        id: 2n,
        status: PaymentStatus.COMPLETED,
        agentId: null,
        fee: new Prisma.Decimal('10.00'),
      });

    const prismaMock = {
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          payment: { findUnique: findPayment },
          commission: { create: commissionCreate },
        }),
      ),
    } as unknown as PrismaService;

    const service = new CommissionService(
      prismaMock,
      { creditCommission } as unknown as WalletService,
    );

    expect(await service.awardCommission({ paymentId: 1n })).toBeNull();
    expect(await service.awardCommission({ paymentId: 2n })).toBeNull();
    expect(commissionCreate).not.toHaveBeenCalled();
    expect(creditCommission).not.toHaveBeenCalled();
  });

  it('credits agent wallet with 40% commission on COMPLETED payment and prevents duplicates', async () => {
    const existingCommission = {
      id: 7n,
      paymentId: 5n,
      agentId: 20n,
      commissionRate: new Prisma.Decimal('0.4000'),
      amount: new Prisma.Decimal('4.00'),
    };

    const paymentFind = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 5n,
      status: PaymentStatus.COMPLETED,
      agentId: 20n,
      fee: new Prisma.Decimal('10.00'),
    });
    const commissionFind = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingCommission);
    const walletFind = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: 90n, userId: 20n });
    const commissionCreate = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue(existingCommission);
    const creditCommission = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          payment: { findUnique: paymentFind },
          commission: {
            findUnique: commissionFind,
            create: commissionCreate,
          },
          wallet: { findUnique: walletFind },
        }),
      ),
    } as unknown as PrismaService;

    const service = new CommissionService(
      prismaMock,
      { creditCommission } as unknown as WalletService,
    );

    const first = await service.awardCommission({ paymentId: 5n });
    expect(first?.id).toBe(7n);
    expect(creditCommission).toHaveBeenCalledWith(
      expect.objectContaining({
        agentWalletId: 90n,
        paymentId: 5n,
        amount: Money.of('4.00'),
      }),
      expect.anything(),
    );

    const duplicate = await service.awardCommission({ paymentId: 5n });
    expect(duplicate?.id).toBe(7n);
    expect(commissionCreate).toHaveBeenCalledTimes(1);
    expect(creditCommission).toHaveBeenCalledTimes(1);
  });
});
