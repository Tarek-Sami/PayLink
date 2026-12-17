import { jest } from '@jest/globals';
import { PaymentStatus, Prisma } from '../../../generated/prisma';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AdminStatsService } from './admin-stats.service';

describe('AdminStatsService', () => {
  it('aggregates daily payment totals, fees, commissions, and failures per biller using exact decimals', async () => {
    const findMany = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
      {
        id: 1n,
        status: PaymentStatus.COMPLETED,
        amount: new Prisma.Decimal('100.00'),
        fee: new Prisma.Decimal('2.00'),
        service: { biller: { code: 'ELECTROCO', name: 'ElectroCo' } },
        commission: { amount: new Prisma.Decimal('0.80') },
      },
      {
        id: 2n,
        status: PaymentStatus.FAILED,
        amount: new Prisma.Decimal('50.00'),
        fee: new Prisma.Decimal('2.00'),
        service: { biller: { code: 'AQUACO', name: 'AquaCo' } },
        commission: null,
      },
      {
        id: 3n,
        status: PaymentStatus.REFUNDED,
        amount: new Prisma.Decimal('80.00'),
        fee: new Prisma.Decimal('2.00'),
        service: { biller: { code: 'ELECTROCO', name: 'ElectroCo' } },
        commission: null,
      },
    ]);

    const service = new AdminStatsService({
      payment: { findMany },
      auditLog: {
        findMany: jest
          .fn<() => Promise<unknown[]>>()
          .mockResolvedValue([{ id: 1n, actorUserId: 1n, action: 'TEST', entityType: 'PAYMENT', entityReference: '1', reason: 'ok', metadata: null, createdAt: new Date() }]),
      },
    } as unknown as PrismaService);

    const stats = await service.getDailyStats('2026-12-15');
    expect(stats.totalPayments).toBe(3);
    expect(stats.completedPayments).toBe(1);
    expect(stats.failedPayments).toBe(1);
    expect(stats.refundedPayments).toBe(1);
    expect(stats.totalVolume).toBe('100.00');
    expect(stats.feesEarned).toBe('2.00');
    expect(stats.commissionsPaid).toBe('0.80');
    expect(stats.byBiller).toHaveLength(2);

    const logs = await service.listAuditLogs();
    expect(logs).toHaveLength(1);
  });
});
