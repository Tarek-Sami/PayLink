import { BadRequestException } from '@nestjs/common';
import { FeeRule, FeeType } from '../../../../generated/prisma';
import { Money } from '../../../common/money/money';

export interface FeeTier {
  minAmount: string;
  maxAmount: string | null;
  feeType: 'FIXED' | 'PERCENTAGE';
  feeValue: string;
}

export interface FeeStrategy {
  readonly feeType: FeeType;
  calculate(amount: Money, rule: FeeRule): Money;
}

function applyMinimumFee(fee: Money, rule: FeeRule): Money {
  const minimum = Money.of(rule.minimumFee);
  return fee.lt(minimum) ? minimum : fee;
}

export class FixedFeeStrategy implements FeeStrategy {
  readonly feeType = FeeType.FIXED;

  calculate(_amount: Money, rule: FeeRule): Money {
    return applyMinimumFee(Money.of(rule.feeValue), rule);
  }
}

export class PercentageFeeStrategy implements FeeStrategy {
  readonly feeType = FeeType.PERCENTAGE;

  calculate(amount: Money, rule: FeeRule): Money {
    const computed = amount.percentage(rule.feeValue);
    return applyMinimumFee(computed, rule);
  }
}

export class TieredFeeStrategy implements FeeStrategy {
  readonly feeType = FeeType.TIERED;

  calculate(amount: Money, rule: FeeRule): Money {
    const tiers = rule.tiersJson as unknown as FeeTier[] | null;
    if (!Array.isArray(tiers) || tiers.length === 0) {
      throw new BadRequestException(
        `Tiered fee rule ${rule.id.toString()} has no configured tiers`,
      );
    }

    const matched = tiers.find((tier) => {
      const min = Money.of(tier.minAmount);
      const max = tier.maxAmount !== null ? Money.of(tier.maxAmount) : null;
      return amount.gte(min) && (max === null || amount.lte(max));
    });

    if (!matched) {
      throw new BadRequestException(
        `No matching tier bracket for amount ${amount.toString()}`,
      );
    }

    const baseFee =
      matched.feeType === 'PERCENTAGE'
        ? amount.percentage(matched.feeValue)
        : Money.of(matched.feeValue);

    return applyMinimumFee(baseFee, rule);
  }
}
