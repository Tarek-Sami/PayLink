import { jest } from '@jest/globals';
import { NotFoundException } from '@nestjs/common';
import { PaymentStatus, Prisma } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { CatalogService } from '../catalog/catalog.service';
import { CommissionService } from '../fees/commission.service';
import { FeeService } from '../fees/fee.service';
import { FraudCheckService } from '../fraud/fraud-check.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import { BillerGatewayPort } from './ports/biller-gateway.port';

describe('PaymentOrchestrationService Callbacks (Edge Cases)', () => {
  const stateMachine = new PaymentStateMachine();

  function buildPayment(status: PaymentStatus) {
    return {
      id: 100n,
      referenceNo: 'PAY-CB-1',
      userId: 5n,
      agentId: null,
      serviceId: 1n,
      inquiryId: null,
      billerReference: 'TOP-PROV-1',
      customerReference: '01012345678',
      amount: new Prisma.Decimal('50.00'),
      fee: new Prisma.Decimal('2.00'),
      total: new Prisma.Decimal('52.00'),
      status,
      failureReason: null,
      retryCount: 0,
      nextRetryAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  function makeService(initialStatus: PaymentStatus, options?: {
    seenEventKeys?: string[];
    forceP2002OnCreate?: boolean;
  }) {
    let current = buildPayment(initialStatus);
    const seen = new Set(options?.seenEventKeys ?? []);
    const captureHold = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const releaseHold = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const awardCommission = jest.fn<() => Promise<unknown>>().mockResolvedValue(null);
    const outboxCreate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const auditRecord = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });

    let txQueue = Promise.resolve();
    const prismaMock = {
      payment: {
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockImplementation(async () => ({ ...current })),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => {
        const next = txQueue.then(() =>
          fn({
            $queryRaw: jest
              .fn<() => Promise<unknown[]>>()
              .mockResolvedValue([{ id: 100n }]),
            callbackEvent: {
              findUnique: jest
                .fn<(args: { where: { eventKey: string } }) => Promise<unknown>>()
                .mockImplementation(async ({ where }) =>
                  seen.has(where.eventKey)
                    ? { id: 1n, eventKey: where.eventKey }
                    : null,
                ),
              create: jest
                .fn<(args: { data: { eventKey: string } }) => Promise<unknown>>()
                .mockImplementation(async ({ data }) => {
                  if (options?.forceP2002OnCreate) {
                    throw p2002;
                  }
                  seen.add(data.eventKey);
                  return { id: 2n, ...data };
                }),
            },
            payment: {
              findUnique: jest
                .fn<() => Promise<unknown>>()
                .mockImplementation(async () => ({ ...current })),
              update: jest
                .fn<(args: { data: Partial<typeof current> }) => Promise<unknown>>()
                .mockImplementation(async ({ data }) => {
                  current = { ...current, ...data };
                  return { ...current };
                }),
            },
            outboxEvent: { create: outboxCreate },
          }),
        );
        txQueue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      }),
    } as unknown as PrismaService;

    const service = new PaymentOrchestrationService(
      prismaMock,
      {} as CatalogService,
      {} as FeeService,
      {} as FraudCheckService,
      { captureHold, releaseHold } as unknown as WalletService,
      { awardCommission } as unknown as CommissionService,
      stateMachine,
      { record: auditRecord } as unknown as AuditService,
      {} as BillerGatewayPort,
    );

    return { service, captureHold, releaseHold, outboxCreate };
  }

  it('handles success callback followed by failure callback (terminal state protection)', async () => {
    const { service, captureHold, releaseHold } = makeService(
      PaymentStatus.SENT_TO_BILLER,
    );

    const first = await service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-success-1',
      referenceNo: 'PAY-CB-1',
      outcome: 'COMPLETED',
      billerReference: 'TOP-1',
      payload: {},
    });
    expect(first.status).toBe('PROCESSED');
    expect(first.payment.status).toBe(PaymentStatus.COMPLETED);
    expect(captureHold).toHaveBeenCalledTimes(1);

    const second = await service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-fail-after-success',
      referenceNo: 'PAY-CB-1',
      outcome: 'FAILED',
      reason: 'Late conflicting failure webhook',
      payload: {},
    });
    expect(second.status).toBe('IGNORED_TERMINAL');
    expect(second.payment.status).toBe(PaymentStatus.COMPLETED);
    expect(releaseHold).not.toHaveBeenCalled();
  });

  it('handles failure callback followed by success callback without capturing released funds', async () => {
    const { service, captureHold, releaseHold } = makeService(
      PaymentStatus.SENT_TO_BILLER,
    );

    const first = await service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-fail-1',
      referenceNo: 'PAY-CB-1',
      outcome: 'FAILED',
      reason: 'Subscriber barred',
      payload: {},
    });
    expect(first.status).toBe('PROCESSED');
    expect(first.payment.status).toBe(PaymentStatus.FAILED);
    expect(releaseHold).toHaveBeenCalledTimes(1);

    const second = await service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-success-after-fail',
      referenceNo: 'PAY-CB-1',
      outcome: 'COMPLETED',
      payload: {},
    });
    expect(second.status).toBe('IGNORED_TERMINAL');
    expect(second.payment.status).toBe(PaymentStatus.FAILED);
    expect(captureHold).not.toHaveBeenCalled();
  });

  it('ignores duplicate callbacks concurrently via eventKey lookup and P2002 race fallback', async () => {
    const { service, captureHold } = makeService(PaymentStatus.SENT_TO_BILLER);

    const [cb1, cb2] = await Promise.all([
      service.handleBillerCallback('TOPUPNET', {
        eventKey: 'evt-concurrent-1',
        referenceNo: 'PAY-CB-1',
        outcome: 'COMPLETED',
        payload: {},
      }),
      service.handleBillerCallback('TOPUPNET', {
        eventKey: 'evt-concurrent-1',
        referenceNo: 'PAY-CB-1',
        outcome: 'COMPLETED',
        payload: {},
      }),
    ]);

    expect([cb1.status, cb2.status].sort()).toEqual([
      'IGNORED_DUPLICATE',
      'PROCESSED',
    ]);
    expect(captureHold).toHaveBeenCalledTimes(1);

    const raceService = makeService(PaymentStatus.SENT_TO_BILLER, {
      forceP2002OnCreate: true,
    });
    const raceResult = await raceService.service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-race',
      referenceNo: 'PAY-CB-1',
      outcome: 'COMPLETED',
      payload: {},
    });
    expect(raceResult.status).toBe('IGNORED_DUPLICATE');
    expect(raceService.captureHold).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when callback references an unknown payment', async () => {
    const prismaEmpty = {
      payment: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
      },
    } as unknown as PrismaService;
    const service = new PaymentOrchestrationService(
      prismaEmpty,
      {} as CatalogService,
      {} as FeeService,
      {} as FraudCheckService,
      {} as WalletService,
      {} as CommissionService,
      stateMachine,
      {} as AuditService,
      {} as BillerGatewayPort,
    );

    await expect(
      service.handleBillerCallback('TOPUPNET', {
        eventKey: 'evt-unknown-pay',
        referenceNo: 'PAY-DOES-NOT-EXIST',
        outcome: 'COMPLETED',
        payload: {},
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('processes delayed callback for UNKNOWN payments and protects REFUNDED/REJECTED/already re-queried terminal payments', async () => {
    // Delayed callback while still UNKNOWN -> resolves payment cleanly
    const unknownState = makeService(PaymentStatus.UNKNOWN);
    const resolved = await unknownState.service.handleBillerCallback('TOPUPNET', {
      eventKey: 'evt-delayed-ok',
      referenceNo: 'PAY-CB-1',
      outcome: 'COMPLETED',
      billerReference: 'TOP-DELAYED-1',
      payload: {},
    });
    expect(resolved.status).toBe('PROCESSED');
    expect(resolved.payment.status).toBe(PaymentStatus.COMPLETED);
    expect(resolved.payment.nextRetryAt).toBeNull();
    expect(unknownState.captureHold).toHaveBeenCalledTimes(1);

    // Delayed callback after PaymentStatusRequeryService or RefundService already finalized -> IGNORED_TERMINAL
    for (const terminal of [PaymentStatus.REFUNDED, PaymentStatus.REJECTED]) {
      const guardState = makeService(terminal);
      const ignored = await guardState.service.handleBillerCallback('TOPUPNET', {
        eventKey: `evt-term-${terminal}`,
        referenceNo: 'PAY-CB-1',
        outcome: 'COMPLETED',
        payload: {},
      });
      expect(ignored.status).toBe('IGNORED_TERMINAL');
      expect(guardState.captureHold).not.toHaveBeenCalled();
      expect(guardState.releaseHold).not.toHaveBeenCalled();
    }
  });
});
