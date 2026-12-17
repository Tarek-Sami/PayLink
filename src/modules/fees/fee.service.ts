import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FeeRule, FeeType, Prisma, RuleScope } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateFeeRuleDto, UpdateFeeRuleDto } from './dto/fees.dto';
import {
  FeeStrategy,
  FixedFeeStrategy,
  PercentageFeeStrategy,
  TieredFeeStrategy,
} from './strategies/fee-strategy';

export interface CalculateFeeResult {
  fee: Money;
  appliedRuleId: string;
  ruleScope: RuleScope;
  feeType: FeeType;
}

const SCOPE_PRECEDENCE: Record<RuleScope, number> = {
  [RuleScope.PROMOTION]: 4,
  [RuleScope.SERVICE]: 3,
  [RuleScope.BILLER]: 2,
  [RuleScope.DEFAULT]: 1,
};

const FEE_RULE_CACHE_TTL_MS = 3_000;

@Injectable()
export class FeeService {
  private readonly strategies: ReadonlyMap<FeeType, FeeStrategy> = new Map<
    FeeType,
    FeeStrategy
  >([
    [FeeType.FIXED, new FixedFeeStrategy()],
    [FeeType.PERCENTAGE, new PercentageFeeStrategy()],
    [FeeType.TIERED, new TieredFeeStrategy()],
  ]);
  private readonly rulesCache = new Map<
    string,
    { value: FeeRule[]; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async calculateFee(input: {
    billerId: bigint;
    serviceId: bigint;
    amount: Money;
    asOf?: Date;
  }): Promise<CalculateFeeResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Amount must be positive');
    }

    const cacheKey = `${input.billerId.toString()}:${input.serviceId.toString()}`;
    const cached = this.rulesCache.get(cacheKey);
    const now = Date.now();
    let candidates: FeeRule[];
    if (cached && cached.expiresAt > now) {
      candidates = cached.value;
    } else {
      candidates = await this.prisma.feeRule.findMany({
        where: {
          isActive: true,
          OR: [
            { serviceId: input.serviceId },
            { billerId: input.billerId, serviceId: null },
            { billerId: null, serviceId: null },
          ],
        },
        orderBy: { id: 'desc' },
      });
      this.rulesCache.set(cacheKey, {
        value: candidates,
        expiresAt: now + FEE_RULE_CACHE_TTL_MS,
      });
    }

    const asOfDate = this.toDateOnlyString(input.asOf ?? new Date());
    const matching = candidates.filter((rule) =>
      this.isRuleApplicable(rule, input.billerId, input.serviceId, input.amount, asOfDate),
    );

    if (matching.length === 0) {
      throw new NotFoundException('No active fee rule configured');
    }

    matching.sort((a, b) => {
      const scopeDiff =
        SCOPE_PRECEDENCE[b.ruleScope] - SCOPE_PRECEDENCE[a.ruleScope];
      if (scopeDiff !== 0) {
        return scopeDiff;
      }
      // Within the same scope, service-specific > biller-specific > global
      const specificityA = (a.serviceId ? 2 : 0) + (a.billerId ? 1 : 0);
      const specificityB = (b.serviceId ? 2 : 0) + (b.billerId ? 1 : 0);
      return specificityB - specificityA;
    });

    const selected = matching[0];
    const strategy = this.strategies.get(selected.feeType);
    if (!strategy) {
      throw new BadRequestException(
        `Unsupported fee type: ${selected.feeType}`,
      );
    }

    const fee = strategy.calculate(input.amount, selected);
    return {
      fee,
      appliedRuleId: selected.id.toString(),
      ruleScope: selected.ruleScope,
      feeType: selected.feeType,
    };
  }

  async listFeeRules() {
    const rules = await this.prisma.feeRule.findMany({
      orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
    });
    return rules.map((r) => this.serializeFeeRule(r));
  }

  async createFeeRule(actorUserId: bigint, dto: CreateFeeRuleDto) {
    const rule = await this.prisma.runInTransaction(async (tx) => {
      const created = await tx.feeRule.create({
        data: {
          billerId: dto.billerId ? BigInt(dto.billerId) : null,
          serviceId: dto.serviceId ? BigInt(dto.serviceId) : null,
          ruleScope: dto.ruleScope,
          feeType: dto.feeType,
          feeValue: new Prisma.Decimal(dto.feeValue),
          tiersJson: dto.tiersJson
            ? (dto.tiersJson as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          minimumFee: dto.minimumFee
            ? Money.of(dto.minimumFee).toDecimal()
            : new Prisma.Decimal('0.00'),
          minAmount: dto.minAmount ? Money.of(dto.minAmount).toDecimal() : null,
          maxAmount: dto.maxAmount ? Money.of(dto.maxAmount).toDecimal() : null,
          startDate: dto.startDate ? new Date(dto.startDate) : null,
          endDate: dto.endDate ? new Date(dto.endDate) : null,
          isActive: dto.isActive ?? true,
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'FEE_RULE_CREATED',
          entityType: 'FEE_RULE',
          entityReference: created.id.toString(),
          reason: `Admin created ${created.ruleScope} ${created.feeType} fee rule`,
        },
        tx,
      );

      return created;
    });

    this.rulesCache.clear();
    return this.serializeFeeRule(rule);
  }

  async updateFeeRule(
    feeRuleId: bigint,
    actorUserId: bigint,
    dto: UpdateFeeRuleDto,
  ) {
    const existing = await this.prisma.feeRule.findUnique({
      where: { id: feeRuleId },
    });
    if (!existing) {
      throw new NotFoundException('Fee rule not found');
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.feeRule.update({
        where: { id: feeRuleId },
        data: {
          feeType: dto.feeType ?? existing.feeType,
          feeValue: dto.feeValue
            ? new Prisma.Decimal(dto.feeValue)
            : existing.feeValue,
          tiersJson:
            dto.tiersJson !== undefined
              ? (dto.tiersJson as unknown as Prisma.InputJsonValue)
              : (existing.tiersJson ?? Prisma.JsonNull),
          minimumFee: dto.minimumFee
            ? Money.of(dto.minimumFee).toDecimal()
            : existing.minimumFee,
          startDate: dto.startDate
            ? new Date(dto.startDate)
            : existing.startDate,
          endDate: dto.endDate ? new Date(dto.endDate) : existing.endDate,
          isActive: dto.isActive ?? existing.isActive,
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'FEE_RULE_UPDATED',
          entityType: 'FEE_RULE',
          entityReference: feeRuleId.toString(),
          reason: 'Admin updated fee rule without redeploying application',
          metadata: {
            feeType: saved.feeType,
            feeValue: saved.feeValue.toString(),
            isActive: saved.isActive,
          },
        },
        tx,
      );

      return saved;
    });

    this.rulesCache.clear();
    return this.serializeFeeRule(updated);
  }

  private isRuleApplicable(
    rule: FeeRule,
    billerId: bigint,
    serviceId: bigint,
    amount: Money,
    asOfDate: string,
  ): boolean {
    if (!rule.isActive) {
      return false;
    }
    if (rule.serviceId !== null && rule.serviceId !== serviceId) {
      return false;
    }
    if (rule.billerId !== null && rule.billerId !== billerId) {
      return false;
    }
    if (rule.minAmount !== null && amount.lt(Money.of(rule.minAmount))) {
      return false;
    }
    if (rule.maxAmount !== null && amount.gt(Money.of(rule.maxAmount))) {
      return false;
    }
    if (
      rule.startDate !== null &&
      asOfDate < this.toDateOnlyString(rule.startDate)
    ) {
      return false;
    }
    if (
      rule.endDate !== null &&
      asOfDate > this.toDateOnlyString(rule.endDate)
    ) {
      return false;
    }
    return true;
  }

  private toDateOnlyString(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private serializeFeeRule(rule: FeeRule) {
    return {
      id: rule.id.toString(),
      billerId: rule.billerId?.toString() ?? null,
      serviceId: rule.serviceId?.toString() ?? null,
      ruleScope: rule.ruleScope,
      feeType: rule.feeType,
      feeValue: rule.feeValue.toString(),
      tiersJson: rule.tiersJson,
      minimumFee: Money.of(rule.minimumFee).toString(),
      minAmount: rule.minAmount ? Money.of(rule.minAmount).toString() : null,
      maxAmount: rule.maxAmount ? Money.of(rule.maxAmount).toString() : null,
      startDate: rule.startDate,
      endDate: rule.endDate,
      isActive: rule.isActive,
    };
  }
}
