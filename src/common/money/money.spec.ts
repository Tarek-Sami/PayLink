import { Prisma } from '../../../generated/prisma';
import { Money } from './money';

describe('Money', () => {
  it('avoids floating-point precision loss for 0.1 + 0.2', () => {
    const total = Money.of('0.10').add('0.20');
    expect(total.toString()).toBe('0.30');
    expect(total.equals('0.30')).toBe(true);
  });

  it('rounds half-up to 2 decimal places', () => {
    expect(Money.of('10.005').toString()).toBe('10.01');
    expect(Money.of('10.004').toString()).toBe('10.00');
  });

  it('converts accurately between EGP and piasters', () => {
    const amount = Money.of('19.99');
    expect(amount.toPiasters()).toBe(1999);
    expect(Money.fromPiasters(1999).toString()).toBe('19.99');
    expect(() => Money.fromPiasters('12.5')).toThrow(
      'Piaster amount must be a finite integer',
    );
  });

  it('computes percentage and multiplication using exact decimals', () => {
    const fee = Money.of('125.50').percentage('2.5');
    expect(fee.toString()).toBe('3.14');
    const commission = fee.multiply(new Prisma.Decimal('0.4'));
    expect(commission.toString()).toBe('1.26');
  });
});
