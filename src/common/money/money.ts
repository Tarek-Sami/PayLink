import { Prisma } from '../../../generated/prisma';

const ZERO = new Prisma.Decimal(0);
const HUNDRED = new Prisma.Decimal(100);

export class Money {
  private readonly value: Prisma.Decimal;

  private constructor(value: Prisma.Decimal) {
    if (!value.isFinite()) {
      throw new Error('Money value must be finite');
    }
    this.value = value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  }

  static of(input: Prisma.Decimal.Value | Money): Money {
    if (input instanceof Money) {
      return input;
    }
    const decimal = new Prisma.Decimal(input);
    return new Money(decimal);
  }

  static zero(): Money {
    return new Money(ZERO);
  }

  static fromPiasters(piasters: number | string | Prisma.Decimal): Money {
    const decimal = new Prisma.Decimal(piasters);
    if (!decimal.isFinite() || !decimal.isInteger()) {
      throw new Error('Piaster amount must be a finite integer');
    }
    return new Money(decimal.div(HUNDRED));
  }

  add(other: Money | Prisma.Decimal.Value): Money {
    return new Money(this.value.plus(Money.of(other).value));
  }

  subtract(other: Money | Prisma.Decimal.Value): Money {
    return new Money(this.value.minus(Money.of(other).value));
  }

  multiply(factor: Prisma.Decimal.Value): Money {
    const raw = this.value.mul(new Prisma.Decimal(factor));
    return new Money(raw);
  }

  percentage(ratePercent: Prisma.Decimal.Value): Money {
    const raw = this.value.mul(new Prisma.Decimal(ratePercent)).div(HUNDRED);
    return new Money(raw);
  }

  negate(): Money {
    return new Money(this.value.negated());
  }

  equals(other: Money | Prisma.Decimal.Value): boolean {
    return this.value.equals(Money.of(other).value);
  }

  gt(other: Money | Prisma.Decimal.Value): boolean {
    return this.value.gt(Money.of(other).value);
  }

  gte(other: Money | Prisma.Decimal.Value): boolean {
    return this.value.gte(Money.of(other).value);
  }

  lt(other: Money | Prisma.Decimal.Value): boolean {
    return this.value.lt(Money.of(other).value);
  }

  lte(other: Money | Prisma.Decimal.Value): boolean {
    return this.value.lte(Money.of(other).value);
  }

  isPositive(): boolean {
    return this.value.gt(ZERO);
  }

  isNegative(): boolean {
    return this.value.lt(ZERO);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  toDecimal(): Prisma.Decimal {
    return this.value;
  }

  toPiasters(): number {
    const piasters = this.value
      .mul(HUNDRED)
      .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
      .toNumber();
    if (!Number.isSafeInteger(piasters)) {
      throw new Error('Piaster value exceeds safe integer range');
    }
    return piasters;
  }

  toString(): string {
    return this.value.toFixed(2);
  }
}
