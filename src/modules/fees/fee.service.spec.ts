import { jest } from '@jest/globals';
import { FeeType, Prisma, RuleScope } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FeeService } from './fee.service';

describe('FeeService (TDD)', () => {
  function makeService(rules: unknown[]) {
    const findMany = jest.fn<() => Promise<unknown[]>>().mockResolvedValue(rules);
    return new FeeService(
      { feeRule: { findMany } } as unknown as PrismaService,
      {} as AuditService,
    );
  }

  it('calculates FIXED fee', async () => {
    const service = makeService([
      {
        id: 1n,
        serviceId: null,
        billerId: null,
        ruleScope: RuleScope.DEFAULT,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('5.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: null,
        endDate: null,
        isActive: true,
      },
    ]);

    const result = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('200.00'),
    });
    expect(result.fee.toString()).toBe('5.00');
    expect(result.feeType).toBe(FeeType.FIXED);
  });

  it('calculates PERCENTAGE fee with minimumFee floor', async () => {
    const service = makeService([
      {
        id: 2n,
        serviceId: 1n,
        billerId: 1n,
        ruleScope: RuleScope.SERVICE,
        feeType: FeeType.PERCENTAGE,
        feeValue: new Prisma.Decimal('1.5000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('3.00'),
        minAmount: null,
        maxAmount: null,
        startDate: null,
        endDate: null,
        isActive: true,
      },
    ]);

    const low = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('100.00'), // 1.50 -> floored to 3.00
    });
    expect(low.fee.toString()).toBe('3.00');

    const high = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('400.00'), // 6.00
    });
    expect(high.fee.toString()).toBe('6.00');
  });

  it('calculates TIERED fee based on amount bracket', async () => {
    const service = makeService([
      {
        id: 3n,
        serviceId: null,
        billerId: 1n,
        ruleScope: RuleScope.BILLER,
        feeType: FeeType.TIERED,
        feeValue: new Prisma.Decimal('0.0000'),
        tiersJson: [
          {
            minAmount: '0.00',
            maxAmount: '100.00',
            feeType: 'FIXED',
            feeValue: '2.00',
          },
          {
            minAmount: '100.01',
            maxAmount: '500.00',
            feeType: 'FIXED',
            feeValue: '5.00',
          },
          {
            minAmount: '500.01',
            maxAmount: null,
            feeType: 'PERCENTAGE',
            feeValue: '2.00',
          },
        ],
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: null,
        endDate: null,
        isActive: true,
      },
    ]);

    expect(
      (
        await service.calculateFee({
          billerId: 1n,
          serviceId: 1n,
          amount: Money.of('50.00'),
        })
      ).fee.toString(),
    ).toBe('2.00');

    expect(
      (
        await service.calculateFee({
          billerId: 1n,
          serviceId: 1n,
          amount: Money.of('250.00'),
        })
      ).fee.toString(),
    ).toBe('5.00');

    expect(
      (
        await service.calculateFee({
          billerId: 1n,
          serviceId: 1n,
          amount: Money.of('1000.00'),
        })
      ).fee.toString(),
    ).toBe('20.00');
  });

  it('gives active PROMOTION precedence over SERVICE, BILLER, and DEFAULT rules, ignoring expired promotions', async () => {
    const today = new Date('2026-12-15T12:00:00Z');
    const service = makeService([
      {
        id: 10n,
        serviceId: null,
        billerId: null,
        ruleScope: RuleScope.DEFAULT,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('4.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: null,
        endDate: null,
        isActive: true,
      },
      {
        id: 11n,
        serviceId: 1n,
        billerId: 1n,
        ruleScope: RuleScope.SERVICE,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('6.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: null,
        endDate: null,
        isActive: true,
      },
      {
        id: 12n,
        serviceId: 1n,
        billerId: 1n,
        ruleScope: RuleScope.PROMOTION,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('1.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: new Date('2026-12-01'),
        endDate: new Date('2026-12-31'),
        isActive: true,
      },
      {
        id: 13n,
        serviceId: 1n,
        billerId: 1n,
        ruleScope: RuleScope.PROMOTION,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('0.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: null,
        maxAmount: null,
        startDate: new Date('2026-11-01'),
        endDate: new Date('2026-11-30'),
        isActive: true,
      },
    ]);

    const promoResult = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('100.00'),
      asOf: today,
    });
    expect(promoResult.appliedRuleId).toBe('12');
    expect(promoResult.ruleScope).toBe(RuleScope.PROMOTION);
    expect(promoResult.fee.toString()).toBe('1.00');

    // Outside promo window -> falls back to SERVICE rule
    const postPromoResult = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('100.00'),
      asOf: new Date('2027-01-05T12:00:00Z'),
    });
    expect(postPromoResult.appliedRuleId).toBe('11');
    expect(postPromoResult.ruleScope).toBe(RuleScope.SERVICE);
    expect(postPromoResult.fee.toString()).toBe('6.00');
  });

  it('creates, updates, and lists fee rules with audit logs', async () => {
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const createdRule = {
      id: 20n,
      billerId: 1n,
      serviceId: 1n,
      ruleScope: RuleScope.SERVICE,
      feeType: FeeType.FIXED,
      feeValue: new Prisma.Decimal('3.5000'),
      tiersJson: null,
      minimumFee: new Prisma.Decimal('0.00'),
      minAmount: null,
      maxAmount: null,
      startDate: null,
      endDate: null,
      isActive: true,
    };

    const prismaMock = {
      feeRule: {
        findMany: jest
          .fn<() => Promise<unknown[]>>()
          .mockResolvedValue([createdRule]),
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdRule),
        create: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdRule),
        update: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          ...createdRule,
          feeValue: new Prisma.Decimal('4.0000'),
        }),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prismaMock)),
    } as unknown as PrismaService;

    const service = new FeeService(prismaMock, {
      record: recordMock,
    } as unknown as AuditService);

    const created = await service.createFeeRule(1n, {
      billerId: '1',
      serviceId: '1',
      ruleScope: RuleScope.SERVICE,
      feeType: FeeType.FIXED,
      feeValue: '3.5000',
    });
    expect(created.id).toBe('20');

    const updated = await service.updateFeeRule(20n, 1n, {
      feeValue: '4.0000',
    });
    expect(updated.feeValue).toBe('4');

    const list = await service.listFeeRules();
    expect(list).toHaveLength(1);
    expect(recordMock).toHaveBeenCalledTimes(2);
  });

  it('rejects non-positive amounts, filters by amount brackets, and throws when missing rule or update target', async () => {
    const service = makeService([
      {
        id: 30n,
        serviceId: 1n,
        billerId: 1n,
        ruleScope: RuleScope.SERVICE,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('4.0000'),
        tiersJson: null,
        minimumFee: new Prisma.Decimal('0.00'),
        minAmount: new Prisma.Decimal('50.00'),
        maxAmount: new Prisma.Decimal('500.00'),
        startDate: null,
        endDate: null,
        isActive: true,
      },
    ]);

    await expect(
      service.calculateFee({
        billerId: 1n,
        serviceId: 1n,
        amount: Money.of('0.00'),
      }),
    ).rejects.toThrow('Amount must be positive');

    // Amount below minAmount (50.00) -> no matching active rule
    await expect(
      service.calculateFee({
        billerId: 1n,
        serviceId: 1n,
        amount: Money.of('20.00'),
      }),
    ).rejects.toThrow('No active fee rule configured');

    // Amount inside bracket succeeds
    const valid = await service.calculateFee({
      billerId: 1n,
      serviceId: 1n,
      amount: Money.of('100.00'),
    });
    expect(valid.fee.toString()).toBe('4.00');

    const missingRuleService = new FeeService(
      {
        feeRule: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
        },
      } as unknown as PrismaService,
      {} as AuditService,
    );
    await expect(
      missingRuleService.updateFeeRule(999n, 1n, { feeValue: '5.00' }),
    ).rejects.toThrow('Fee rule not found');
  });
});
