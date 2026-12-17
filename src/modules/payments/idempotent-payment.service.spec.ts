import { jest } from '@jest/globals';
import { PaymentStatus, Prisma } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import {
  IdempotencyConflictException,
  IdempotentPaymentService,
} from './idempotent-payment.service';

describe('IdempotentPaymentService (Unit)', () => {
  const stateMachine = new PaymentStateMachine();

  it('returns original payment without holding funds again when idempotencyKey and payload match', async () => {
    const service = new IdempotentPaymentService(
      {} as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    const request = {
      userId: 1n,
      serviceId: 2n,
      idempotencyKey: 'idem-1',
      customerReference: 'MTR-100',
      amount: Money.of('100.00'),
      fee: Money.of('2.00'),
    };
    const expectedHash = service.computeRequestHash(request);

    const existingPayment = {
      id: 99n,
      referenceNo: 'PAY-99',
      userId: 1n,
      serviceId: 2n,
      idempotencyKey: 'idem-1',
      requestHash: expectedHash,
      customerReference: 'MTR-100',
      amount: new Prisma.Decimal('100.00'),
      fee: new Prisma.Decimal('2.00'),
      total: new Prisma.Decimal('102.00'),
      status: PaymentStatus.FUNDS_HELD,
    };

    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue(existingPayment);
    const runInTransaction = jest.fn();
    const holdFunds = jest.fn();

    const wiredService = new IdempotentPaymentService(
      {
        payment: { findUnique },
        runInTransaction,
      } as unknown as PrismaService,
      { holdFunds } as unknown as WalletService,
      stateMachine,
      {} as AuditService,
    );

    const result = await wiredService.initiatePayment(request);
    expect(result.duplicate).toBe(true);
    expect(result.payment.id).toBe(99n);
    expect(runInTransaction).not.toHaveBeenCalled();
    expect(holdFunds).not.toHaveBeenCalled();
  });

  it('throws IdempotencyConflictException (409) when idempotencyKey matches but payload differs', async () => {
    const findUnique = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 99n,
      userId: 1n,
      idempotencyKey: 'idem-1',
      requestHash: 'different-hash-value',
    });

    const service = new IdempotentPaymentService(
      { payment: { findUnique } } as unknown as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    await expect(
      service.initiatePayment({
        userId: 1n,
        serviceId: 2n,
        idempotencyKey: 'idem-1',
        customerReference: 'MTR-200',
        amount: Money.of('150.00'),
      }),
    ).rejects.toThrow(IdempotencyConflictException);
  });

  it('recovers safely when database throws P2002 unique constraint during concurrent race', async () => {
    const service = new IdempotentPaymentService(
      {} as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    const request = {
      userId: 1n,
      serviceId: 2n,
      idempotencyKey: 'idem-race',
      customerReference: 'MTR-300',
      amount: Money.of('50.00'),
      fee: Money.of('2.00'),
    };
    const expectedHash = service.computeRequestHash(request);

    const committedPayment = {
      id: 555n,
      referenceNo: 'PAY-555',
      userId: 1n,
      serviceId: 2n,
      idempotencyKey: 'idem-race',
      requestHash: expectedHash,
      status: PaymentStatus.FUNDS_HELD,
    };

    const p2002 = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (user_id, idempotency_key)',
      { code: 'P2002', clientVersion: '6.19.0' },
    );

    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(committedPayment);

    const runInTransaction = jest
      .fn<() => Promise<unknown>>()
      .mockRejectedValue(p2002);

    const wiredService = new IdempotentPaymentService(
      {
        payment: { findUnique },
        runInTransaction,
      } as unknown as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    const result = await wiredService.initiatePayment(request);
    expect(result.duplicate).toBe(true);
    expect(result.payment.id).toBe(555n);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});
