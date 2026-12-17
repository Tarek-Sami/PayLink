import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PaymentStatus } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  MAX_REQUERY_ATTEMPTS,
  REQUERY_DELAYS_MS,
  REQUERY_LEASE_MS,
} from './domain/payment-requery-policy';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import {
  BILLER_GATEWAY,
  type BillerGatewayPort,
  type BillerPayResponse,
} from './ports/biller-gateway.port';

export { MAX_REQUERY_ATTEMPTS, REQUERY_DELAYS_MS, REQUERY_LEASE_MS };

interface LockedRow {
  id: bigint;
}

@Injectable()
export class PaymentStatusRequeryService implements OnModuleDestroy {
  private readonly logger = new Logger(PaymentStatusRequeryService.name);
  private isPolling = false;
  private isShuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(BILLER_GATEWAY)
    private readonly billerGateway: BillerGatewayPort,
    private readonly paymentOrchestration: PaymentOrchestrationService,
    private readonly auditService: AuditService,
  ) {}

  onModuleDestroy(): void {
    this.isShuttingDown = true;
  }

  @Cron(CronExpression.EVERY_30_SECONDS)
  async handleScheduledRequeries(): Promise<void> {
    if (
      process.env.PAYLINK_WORKERS_ENABLED === 'false' ||
      this.isShuttingDown ||
      this.isPolling
    ) {
      return;
    }
    this.isPolling = true;
    try {
      await this.requeryDueUnknownPayments();
    } catch (error: unknown) {
      if (!this.isShuttingDown) {
        this.logger.warn(
          `Scheduled payment re-query failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    } finally {
      this.isPolling = false;
    }
  }

  async requeryDueUnknownPayments(now: Date = new Date()): Promise<number> {
    const due = await this.prisma.payment.findMany({
      where: {
        status: PaymentStatus.UNKNOWN,
        retryCount: { lt: MAX_REQUERY_ATTEMPTS },
        nextRetryAt: { lte: now },
      },
      orderBy: { nextRetryAt: 'asc' },
      take: 25,
    });

    let processed = 0;
    for (const payment of due) {
      await this.requeryPaymentById(payment.id, now);
      processed += 1;
    }
    return processed;
  }

  async requeryPaymentById(
    paymentId: bigint,
    fixedNow?: Date,
  ): Promise<PaymentStatus | null> {
    const checkTime = fixedNow ?? new Date();
    const snapshot = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { service: { include: { biller: true } } },
    });
    if (!snapshot || snapshot.status !== PaymentStatus.UNKNOWN) {
      return snapshot?.status ?? null;
    }
    if (snapshot.retryCount >= MAX_REQUERY_ATTEMPTS) {
      return snapshot.status;
    }
    if (
      !snapshot.nextRetryAt ||
      snapshot.nextRetryAt.getTime() > checkTime.getTime()
    ) {
      return snapshot.status;
    }

    // Atomically lease this attempt so overlapping cron ticks or sibling workers cannot double-query
    const claimed = await this.prisma.payment.updateMany({
      where: {
        id: paymentId,
        status: PaymentStatus.UNKNOWN,
        retryCount: snapshot.retryCount,
        nextRetryAt: { lte: checkTime },
      },
      data: {
        nextRetryAt: new Date(checkTime.getTime() + REQUERY_LEASE_MS),
      },
    });
    if (claimed.count === 0) {
      return snapshot.status;
    }

    let billerStatus: BillerPayResponse;
    try {
      billerStatus = await this.billerGateway.queryStatus({
        paymentId: snapshot.id,
        referenceNo: snapshot.referenceNo,
        billerCode: snapshot.service.biller.code,
        billerReference: snapshot.billerReference,
      });
    } catch (error: unknown) {
      this.logger.warn(
        `Unexpected error querying biller status for ${snapshot.referenceNo}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      billerStatus = {
        outcome: 'TIMEOUT',
        reason: 'Unexpected status query failure',
      };
    }

    const referenceTime = fixedNow ?? new Date();

    return this.prisma.runInTransaction(async (tx) => {
      await tx.$queryRaw<LockedRow[]>`
        SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE
      `;

      const current = await tx.payment.findUnique({
        where: { id: paymentId },
      });
      if (!current) {
        return null;
      }
      // Idempotency guard: if a callback or concurrent worker already resolved or advanced it, exit safely
      if (
        current.status !== PaymentStatus.UNKNOWN ||
        current.retryCount !== snapshot.retryCount
      ) {
        return current.status;
      }

      if (
        billerStatus.outcome === 'COMPLETED' ||
        billerStatus.outcome === 'FAILED'
      ) {
        const finalized =
          await this.paymentOrchestration.finalizeOutcomeWithinTx(tx, current, {
            outcome: billerStatus.outcome,
            actorUserId: current.userId,
            billerReference: billerStatus.billerReference,
            reason: billerStatus.reason,
          });
        await this.auditService.record(
          {
            actorUserId: current.userId,
            action: 'PAYMENT_REQUERY_RESOLVED',
            entityType: 'PAYMENT',
            entityReference: current.id.toString(),
            reason: `Status re-query resolved UNKNOWN payment to ${finalized.status}`,
            metadata: { retryAttempt: current.retryCount + 1 },
          },
          tx,
        );
        return finalized.status;
      }

      // Still uncertain: keep UNKNOWN and keep funds held!
      const nextRetryCount = current.retryCount + 1;
      const delayIndex = nextRetryCount; // 1 -> +5m, 2 -> +15m, >=3 -> exhausted
      const nextRetryAt =
        delayIndex < REQUERY_DELAYS_MS.length
          ? new Date(referenceTime.getTime() + REQUERY_DELAYS_MS[delayIndex])
          : null;

      await tx.payment.update({
        where: { id: current.id },
        data: {
          retryCount: nextRetryCount,
          nextRetryAt,
        },
      });

      await this.auditService.record(
        {
          actorUserId: current.userId,
          action: 'PAYMENT_REQUERY_STILL_UNKNOWN',
          entityType: 'PAYMENT',
          entityReference: current.id.toString(),
          reason:
            nextRetryAt === null
              ? 'Exhausted 3 status re-queries (1m, 5m, 15m); retaining UNKNOWN and held funds for support review'
              : `Status re-query #${nextRetryCount} inconclusive; scheduled next check`,
          metadata: {
            retryCount: nextRetryCount,
            nextRetryAt: nextRetryAt?.toISOString() ?? null,
          },
        },
        tx,
      );

      this.logger.debug(
        `Payment ${current.referenceNo} remains UNKNOWN after re-query #${nextRetryCount}`,
      );
      return PaymentStatus.UNKNOWN;
    });
  }
}
