import { PaymentStatus } from '../../../../generated/prisma';
import {
  InvalidPaymentTransitionError,
  PaymentStateMachine,
} from './payment-state-machine';

describe('PaymentStateMachine', () => {
  const machine = new PaymentStateMachine();

  describe('allowed transitions', () => {
    it.each<[PaymentStatus, PaymentStatus]>([
      [PaymentStatus.INITIATED, PaymentStatus.FUNDS_HELD],
      [PaymentStatus.INITIATED, PaymentStatus.REJECTED],
      [PaymentStatus.FUNDS_HELD, PaymentStatus.SENT_TO_BILLER],
      [PaymentStatus.SENT_TO_BILLER, PaymentStatus.COMPLETED],
      [PaymentStatus.SENT_TO_BILLER, PaymentStatus.FAILED],
      [PaymentStatus.SENT_TO_BILLER, PaymentStatus.UNKNOWN],
      [PaymentStatus.UNKNOWN, PaymentStatus.COMPLETED],
      [PaymentStatus.UNKNOWN, PaymentStatus.FAILED],
      [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED],
    ])('allows transition from %s to %s', (from, to) => {
      expect(machine.canTransition(from, to)).toBe(true);
      expect(machine.transition(from, to)).toBe(to);
    });
  });

  describe('disallowed transitions', () => {
    it.each<[PaymentStatus, PaymentStatus]>([
      [PaymentStatus.INITIATED, PaymentStatus.SENT_TO_BILLER],
      [PaymentStatus.INITIATED, PaymentStatus.COMPLETED],
      [PaymentStatus.FUNDS_HELD, PaymentStatus.COMPLETED],
      [PaymentStatus.FUNDS_HELD, PaymentStatus.REFUNDED],
      [PaymentStatus.FAILED, PaymentStatus.REFUNDED],
      [PaymentStatus.FAILED, PaymentStatus.COMPLETED],
      [PaymentStatus.COMPLETED, PaymentStatus.FAILED],
      [PaymentStatus.REJECTED, PaymentStatus.FUNDS_HELD],
      [PaymentStatus.REJECTED, PaymentStatus.COMPLETED],
      [PaymentStatus.REFUNDED, PaymentStatus.COMPLETED],
      [PaymentStatus.COMPLETED, PaymentStatus.COMPLETED],
    ])('rejects invalid transition from %s to %s', (from, to) => {
      expect(machine.canTransition(from, to)).toBe(false);
      expect(() => machine.transition(from, to)).toThrow(
        InvalidPaymentTransitionError,
      );
    });
  });

  it('correctly identifies terminal and refundable states', () => {
    expect(machine.getAllowedTransitions(PaymentStatus.FAILED)).toEqual([]);
    expect(machine.getAllowedTransitions(PaymentStatus.REJECTED)).toEqual([]);
    expect(machine.getAllowedTransitions(PaymentStatus.REFUNDED)).toEqual([]);
    expect(machine.getAllowedTransitions(PaymentStatus.COMPLETED)).toEqual([
      PaymentStatus.REFUNDED,
    ]);
    expect(machine.isTerminal(PaymentStatus.FAILED)).toBe(true);
    expect(machine.isTerminal(PaymentStatus.REJECTED)).toBe(true);
    expect(machine.isTerminal(PaymentStatus.REFUNDED)).toBe(true);
    expect(machine.isTerminal(PaymentStatus.COMPLETED)).toBe(false);
    expect(machine.isTerminal(PaymentStatus.UNKNOWN)).toBe(false);
  });
});
