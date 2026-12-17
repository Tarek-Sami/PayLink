import { PaymentStatus } from '../../../../generated/prisma';

export class InvalidPaymentTransitionError extends Error {
  constructor(
    public readonly from: PaymentStatus,
    public readonly to: PaymentStatus,
  ) {
    super(`Invalid payment status transition: ${from} -> ${to}`);
    this.name = 'InvalidPaymentTransitionError';
  }
}

export interface PaymentState {
  readonly status: PaymentStatus;
  getAllowedTransitions(): readonly PaymentStatus[];
  canTransitionTo(nextStatus: PaymentStatus): boolean;
  transitionTo(nextStatus: PaymentStatus): PaymentStatus;
}

class BasePaymentState implements PaymentState {
  private readonly allowedSet: ReadonlySet<PaymentStatus>;

  constructor(
    public readonly status: PaymentStatus,
    private readonly allowed: readonly PaymentStatus[],
  ) {
    this.allowedSet = new Set(allowed);
  }

  getAllowedTransitions(): readonly PaymentStatus[] {
    return this.allowed;
  }

  canTransitionTo(nextStatus: PaymentStatus): boolean {
    return this.allowedSet.has(nextStatus);
  }

  transitionTo(nextStatus: PaymentStatus): PaymentStatus {
    if (!this.canTransitionTo(nextStatus)) {
      throw new InvalidPaymentTransitionError(this.status, nextStatus);
    }
    return nextStatus;
  }
}

class InitiatedState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.INITIATED, [
      PaymentStatus.FUNDS_HELD,
      PaymentStatus.REJECTED,
    ]);
  }
}

class FundsHeldState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.FUNDS_HELD, [PaymentStatus.SENT_TO_BILLER]);
  }
}

class SentToBillerState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.SENT_TO_BILLER, [
      PaymentStatus.COMPLETED,
      PaymentStatus.FAILED,
      PaymentStatus.UNKNOWN,
    ]);
  }
}

class UnknownState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.UNKNOWN, [
      PaymentStatus.COMPLETED,
      PaymentStatus.FAILED,
    ]);
  }
}

class CompletedState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.COMPLETED, [PaymentStatus.REFUNDED]);
  }
}

class FailedState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.FAILED, []);
  }
}

class RejectedState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.REJECTED, []);
  }
}

class RefundedState extends BasePaymentState {
  constructor() {
    super(PaymentStatus.REFUNDED, []);
  }
}

export class PaymentStateMachine {
  private readonly states: ReadonlyMap<PaymentStatus, PaymentState> = new Map<
    PaymentStatus,
    PaymentState
  >([
    [PaymentStatus.INITIATED, new InitiatedState()],
    [PaymentStatus.FUNDS_HELD, new FundsHeldState()],
    [PaymentStatus.SENT_TO_BILLER, new SentToBillerState()],
    [PaymentStatus.UNKNOWN, new UnknownState()],
    [PaymentStatus.COMPLETED, new CompletedState()],
    [PaymentStatus.FAILED, new FailedState()],
    [PaymentStatus.REJECTED, new RejectedState()],
    [PaymentStatus.REFUNDED, new RefundedState()],
  ]);

  getState(status: PaymentStatus): PaymentState {
    const state = this.states.get(status);
    if (!state) {
      throw new Error(`Unsupported payment status: ${status}`);
    }
    return state;
  }

  canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
    return this.getState(from).canTransitionTo(to);
  }

  transition(from: PaymentStatus, to: PaymentStatus): PaymentStatus {
    return this.getState(from).transitionTo(to);
  }

  getAllowedTransitions(status: PaymentStatus): readonly PaymentStatus[] {
    return this.getState(status).getAllowedTransitions();
  }

  isTerminal(status: PaymentStatus): boolean {
    return this.getAllowedTransitions(status).length === 0;
  }
}
