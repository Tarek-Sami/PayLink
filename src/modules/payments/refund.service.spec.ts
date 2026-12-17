import { jest } from '@jest/globals';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PaymentStatus, Prisma, RefundStatus } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import { RefundReviewDecision } from './dto/payments.dto';
import { RefundService } from './refund.service';

describe('RefundService', () => {
  const stateMachine = new PaymentStateMachine();

  it('forbids refund request from non-owner customer and rejects non-COMPLETED payments', async () => {
    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({
        id: 1n,
        referenceNo: 'PAY-1',
        userId: 10n,
        status: PaymentStatus.COMPLETED,
        total: new Prisma.Decimal('102.00'),
      })
      .mockResolvedValueOnce({
        id: 2n,
        referenceNo: 'PAY-2',
        userId: 10n,
        status: PaymentStatus.FAILED,
        total: new Prisma.Decimal('102.00'),
      });

    const service = new RefundService(
      { payment: { findUnique } } as unknown as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    await expect(
      service.requestRefund('PAY-1', 99n, { reason: 'Not my payment' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.requestRefund('PAY-2', 10n, { reason: 'Payment failed' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('prevents duplicate refund requests on P2002 with ConflictException', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });
    const service = new RefundService(
      {
        payment: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 1n,
            referenceNo: 'PAY-1',
            userId: 10n,
            status: PaymentStatus.COMPLETED,
            total: new Prisma.Decimal('102.00'),
          }),
        },
        runInTransaction: jest.fn<() => Promise<unknown>>().mockRejectedValue(p2002),
      } as unknown as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    await expect(
      service.requestRefund('PAY-1', 10n, { reason: 'Duplicate request' }),
    ).rejects.toThrow(ConflictException);
  });

  it('prevents duplicate processing when refund is no longer PENDING', async () => {
    const service = new RefundService(
      {
        runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
          fn({
            $queryRaw: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ id: 5n }]),
            refundRequest: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 5n,
                paymentId: 1n,
                customerId: 10n,
                status: RefundStatus.PROCESSED,
                amount: new Prisma.Decimal('102.00'),
              }),
            },
          }),
        ),
      } as unknown as PrismaService,
      {} as WalletService,
      stateMachine,
      {} as AuditService,
    );

    await expect(
      service.reviewRefund(5n, 99n, { decision: RefundReviewDecision.APPROVE }),
    ).rejects.toThrow(ConflictException);
  });

  it('processes approved refund once: credits wallet, transitions COMPLETED -> REFUNDED, and writes outbox', async () => {
    const creditRefund = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const paymentUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const refundUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 5n,
      paymentId: 1n,
      customerId: 10n,
      reviewedById: 99n,
      amount: new Prisma.Decimal('102.00'),
      reason: 'Service down',
      status: RefundStatus.PROCESSED,
      requestedAt: new Date(),
      reviewedAt: new Date(),
    });
    const outboxCreate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

    const service = new RefundService(
      {
        runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
          fn({
            $queryRaw: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ id: 5n }]),
            refundRequest: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 5n,
                paymentId: 1n,
                customerId: 10n,
                amount: new Prisma.Decimal('102.00'),
                reason: 'Service down',
                status: RefundStatus.PENDING,
              }),
              update: refundUpdate,
            },
            payment: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 1n,
                referenceNo: 'PAY-1',
                userId: 10n,
                status: PaymentStatus.COMPLETED,
              }),
              update: paymentUpdate,
            },
            wallet: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 20n,
                userId: 10n,
              }),
            },
            outboxEvent: { create: outboxCreate },
          }),
        ),
      } as unknown as PrismaService,
      { creditRefund } as unknown as WalletService,
      stateMachine,
      { record: recordMock } as unknown as AuditService,
    );

    const res = await service.reviewRefund(5n, 99n, {
      decision: RefundReviewDecision.APPROVE,
    });

    expect(res.status).toBe(RefundStatus.PROCESSED);
    expect(creditRefund).toHaveBeenCalledTimes(1);
    expect(paymentUpdate).toHaveBeenCalledWith({
      where: { id: 1n },
      data: { status: PaymentStatus.REFUNDED },
    });
    expect(outboxCreate).toHaveBeenCalledTimes(1);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('rejects refund requests when reviewer selects REJECT and supports role-scoped listRefunds', async () => {
    const creditRefund = jest.fn<() => Promise<unknown>>();
    const paymentUpdate = jest.fn<() => Promise<unknown>>();
    const refundUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 6n,
      paymentId: 1n,
      customerId: 10n,
      reviewedById: 99n,
      amount: new Prisma.Decimal('102.00'),
      reason: 'Changed mind',
      status: RefundStatus.REJECTED,
      requestedAt: new Date(),
      reviewedAt: new Date(),
    });
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const findManyMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);

    const service = new RefundService(
      {
        refundRequest: { findMany: findManyMock },
        runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
          fn({
            $queryRaw: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ id: 6n }]),
            refundRequest: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 6n,
                paymentId: 1n,
                customerId: 10n,
                amount: new Prisma.Decimal('102.00'),
                status: RefundStatus.PENDING,
              }),
              update: refundUpdate,
            },
          }),
        ),
      } as unknown as PrismaService,
      { creditRefund } as unknown as WalletService,
      stateMachine,
      { record: recordMock } as unknown as AuditService,
    );

    const rejected = await service.reviewRefund(6n, 99n, {
      decision: RefundReviewDecision.REJECT,
      note: 'Already delivered',
    });
    expect(rejected.status).toBe(RefundStatus.REJECTED);
    expect(creditRefund).not.toHaveBeenCalled();
    expect(paymentUpdate).not.toHaveBeenCalled();

    const { UserRole } = await import('../../../generated/prisma');
    await service.listRefunds(10n, UserRole.CUSTOMER, RefundStatus.PENDING);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { customerId: 10n, status: RefundStatus.PENDING },
      orderBy: { requestedAt: 'desc' },
    });

    await service.listRefunds(99n, UserRole.SUPPORT);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { customerId: undefined, status: undefined },
      orderBy: { requestedAt: 'desc' },
    });
  });
});
