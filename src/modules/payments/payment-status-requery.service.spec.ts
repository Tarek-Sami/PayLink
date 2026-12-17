import { jest } from '@jest/globals';
import { PaymentStatus } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import {
  MAX_REQUERY_ATTEMPTS,
  PaymentStatusRequeryService,
} from './payment-status-requery.service';
import { BillerGatewayPort } from './ports/biller-gateway.port';

describe('PaymentStatusRequeryService', () => {
  const baseNow = new Date('2026-12-15T12:00:00Z');

  function setup(overrides: {
    status?: PaymentStatus;
    retryCount?: number;
    nextRetryAt?: Date | null;
    claimCount?: number;
    txRetryCount?: number;
    txStatus?: PaymentStatus;
    queryOutcome?: 'COMPLETED' | 'FAILED' | 'TIMEOUT';
    queryThrows?: boolean;
  }) {
    const initialNextRetryAt =
      overrides.nextRetryAt !== undefined
        ? overrides.nextRetryAt
        : new Date(baseNow.getTime() - 1_000);

    const current = {
      id: 10n,
      referenceNo: 'PAY-UNK-10',
      userId: 5n,
      billerReference: null,
      status: overrides.status ?? PaymentStatus.UNKNOWN,
      retryCount: overrides.retryCount ?? 0,
      nextRetryAt: initialNextRetryAt,
      service: { biller: { code: 'ELECTROCO' } },
    };

    const txCurrent = {
      ...current,
      status: overrides.txStatus ?? current.status,
      retryCount: overrides.txRetryCount ?? current.retryCount,
    };

    const paymentUpdate = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ ...current });
    const paymentUpdateMany = jest
      .fn<() => Promise<{ count: number }>>()
      .mockResolvedValue({ count: overrides.claimCount ?? 1 });
    const finalizeOutcomeWithinTx = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({
        ...current,
        status:
          overrides.queryOutcome === 'FAILED'
            ? PaymentStatus.FAILED
            : PaymentStatus.COMPLETED,
      });
    const auditRecord = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      payment: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(current),
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([current]),
        updateMany: paymentUpdateMany,
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $queryRaw: jest
            .fn<() => Promise<unknown[]>>()
            .mockResolvedValue([{ id: 10n }]),
          payment: {
            findUnique: jest
              .fn<() => Promise<unknown>>()
              .mockResolvedValue(txCurrent),
            update: paymentUpdate,
          },
        }),
      ),
    } as unknown as PrismaService;

    const queryStatusMock = overrides.queryThrows
      ? jest
          .fn<BillerGatewayPort['queryStatus']>()
          .mockRejectedValue(new Error('Socket hang up'))
      : jest.fn<BillerGatewayPort['queryStatus']>().mockResolvedValue({
          outcome: overrides.queryOutcome ?? 'TIMEOUT',
          billerReference: 'EXT-99',
          reason: 'Still processing',
        });

    const gatewayMock: BillerGatewayPort = {
      inquire: jest.fn<BillerGatewayPort['inquire']>(),
      pay: jest.fn<BillerGatewayPort['pay']>(),
      queryStatus: queryStatusMock,
      verifyAndParseCallback: jest.fn<BillerGatewayPort['verifyAndParseCallback']>(),
    };

    const service = new PaymentStatusRequeryService(
      prismaMock,
      gatewayMock,
      { finalizeOutcomeWithinTx } as unknown as PaymentOrchestrationService,
      { record: auditRecord } as unknown as AuditService,
    );

    return {
      service,
      paymentUpdate,
      paymentUpdateMany,
      finalizeOutcomeWithinTx,
      queryStatusMock,
    };
  }

  it('follows the 1m -> +5m -> +15m schedule accurately from reference time and retains UNKNOWN with held funds', async () => {
    // Attempt 1 at +1m (retryCount 0 -> 1, nextRetryAt = +5 minutes)
    const step1 = setup({ retryCount: 0, queryOutcome: 'TIMEOUT' });
    const status1 = await step1.service.requeryPaymentById(10n, baseNow);
    expect(status1).toBe(PaymentStatus.UNKNOWN);
    expect(step1.finalizeOutcomeWithinTx).not.toHaveBeenCalled();
    expect(step1.paymentUpdate).toHaveBeenCalledWith({
      where: { id: 10n },
      data: {
        retryCount: 1,
        nextRetryAt: new Date('2026-12-15T12:05:00Z'),
      },
    });

    // Attempt 2 at +5m (retryCount 1 -> 2, nextRetryAt = +15 minutes)
    const t2 = new Date('2026-12-15T12:05:00Z');
    const step2 = setup({
      retryCount: 1,
      nextRetryAt: t2,
      queryOutcome: 'TIMEOUT',
    });
    await step2.service.requeryPaymentById(10n, t2);
    expect(step2.finalizeOutcomeWithinTx).not.toHaveBeenCalled();
    expect(step2.paymentUpdate).toHaveBeenCalledWith({
      where: { id: 10n },
      data: {
        retryCount: 2,
        nextRetryAt: new Date('2026-12-15T12:20:00Z'),
      },
    });

    // Attempt 3 at +15m (retryCount 2 -> 3, exhausted -> nextRetryAt = null, status stays UNKNOWN)
    const t3 = new Date('2026-12-15T12:20:00Z');
    const step3 = setup({
      retryCount: 2,
      nextRetryAt: t3,
      queryOutcome: 'TIMEOUT',
    });
    await step3.service.requeryPaymentById(10n, t3);
    expect(step3.finalizeOutcomeWithinTx).not.toHaveBeenCalled();
    expect(step3.paymentUpdate).toHaveBeenCalledWith({
      where: { id: 10n },
      data: {
        retryCount: 3,
        nextRetryAt: null,
      },
    });

    // Beyond MAX_REQUERY_ATTEMPTS -> does not re-query biller again
    const step4 = setup({ retryCount: MAX_REQUERY_ATTEMPTS, nextRetryAt: null });
    await step4.service.requeryPaymentById(10n, t3);
    expect(step4.queryStatusMock).not.toHaveBeenCalled();
  });

  it('prevents 30s cron execution from consuming attempts prematurely before nextRetryAt', async () => {
    const scheduledAt = new Date('2026-12-15T12:05:00Z');
    const earlyTick = new Date('2026-12-15T12:00:30Z');
    const premature = setup({
      retryCount: 1,
      nextRetryAt: scheduledAt,
    });

    const status = await premature.service.requeryPaymentById(10n, earlyTick);
    expect(status).toBe(PaymentStatus.UNKNOWN);
    expect(premature.paymentUpdateMany).not.toHaveBeenCalled();
    expect(premature.queryStatusMock).not.toHaveBeenCalled();
  });

  it('prevents concurrent workers from claiming or double-advancing the same re-query attempt', async () => {
    // Worker lost the atomic lease claim (updateMany.count === 0)
    const lostLease = setup({ claimCount: 0 });
    await lostLease.service.requeryPaymentById(10n, baseNow);
    expect(lostLease.queryStatusMock).not.toHaveBeenCalled();
    expect(lostLease.paymentUpdate).not.toHaveBeenCalled();

    // Even if another process incremented retryCount between snapshot and FOR UPDATE, exit without modifying
    const staleRow = setup({
      retryCount: 0,
      txRetryCount: 1,
      queryOutcome: 'TIMEOUT',
    });
    const staleStatus = await staleRow.service.requeryPaymentById(10n, baseNow);
    expect(staleStatus).toBe(PaymentStatus.UNKNOWN);
    expect(staleRow.paymentUpdate).not.toHaveBeenCalled();
    expect(staleRow.finalizeOutcomeWithinTx).not.toHaveBeenCalled();
  });

  it('resolves UNKNOWN payment to COMPLETED/FAILED once, recovers from thrown gateway error, and skips terminal states', async () => {
    const resolved = setup({ queryOutcome: 'COMPLETED' });
    const status = await resolved.service.requeryPaymentById(10n, baseNow);
    expect(status).toBe(PaymentStatus.COMPLETED);
    expect(resolved.finalizeOutcomeWithinTx).toHaveBeenCalledTimes(1);

    const thrownError = setup({ queryThrows: true, retryCount: 0 });
    const errStatus = await thrownError.service.requeryPaymentById(10n, baseNow);
    expect(errStatus).toBe(PaymentStatus.UNKNOWN);
    expect(thrownError.paymentUpdate).toHaveBeenCalledWith({
      where: { id: 10n },
      data: {
        retryCount: 1,
        nextRetryAt: new Date('2026-12-15T12:05:00Z'),
      },
    });

    for (const terminalStatus of [
      PaymentStatus.COMPLETED,
      PaymentStatus.FAILED,
      PaymentStatus.REJECTED,
      PaymentStatus.REFUNDED,
    ]) {
      const done = setup({ status: terminalStatus });
      const resStatus = await done.service.requeryPaymentById(10n, baseNow);
      expect(resStatus).toBe(terminalStatus);
      expect(done.queryStatusMock).not.toHaveBeenCalled();
    }
  });
});
