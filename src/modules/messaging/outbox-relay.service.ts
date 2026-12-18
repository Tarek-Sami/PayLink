import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '../../../generated/prisma';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  MESSAGE_BROKER,
  type MessageBrokerPort,
  type PayLinkDomainEvent,
} from './messaging.types';
import { MAX_OUTBOX_RETRIES } from './rabbitmq.constants';

const OUTBOX_DEFAULT_BATCH_SIZE = 200;
const OUTBOX_MAX_BATCHES_PER_TICK = 10;
const OUTBOX_PUBLISH_CONCURRENCY = 16;
const OUTBOX_BROKER_BATCH_SIZE = 32;

type OutboxRow = {
  id: bigint;
  eventId: string;
  eventType: string;
  aggregateId: string;
  payload: Prisma.JsonValue;
  createdAt: Date;
};

type OutboxDbClient = Pick<PrismaService, 'outboxEvent'>;

@Injectable()
export class OutboxRelayService implements OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private isFlushing = false;
  private isShuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MESSAGE_BROKER)
    private readonly messageBroker: MessageBrokerPort,
  ) {}

  onModuleDestroy(): void {
    this.isShuttingDown = true;
  }

  /**
   * Polls pending outbox events at 250ms cadence and drains full batches back-to-back
   * so the relay sustains well above 100 events/sec without building backlog.
   */
  @Interval(250)
  async handleOutboxFlush(): Promise<void> {
    if (
      process.env.PAYLINK_WORKERS_ENABLED === 'false' ||
      this.isShuttingDown ||
      this.isFlushing
    ) {
      return;
    }
    this.isFlushing = true;
    try {
      for (let batch = 0; batch < OUTBOX_MAX_BATCHES_PER_TICK; batch += 1) {
        if (this.isShuttingDown) {
          break;
        }
        const { published, failed } = await this.flushPendingEvents(
          OUTBOX_DEFAULT_BATCH_SIZE,
        );
        if (published + failed < OUTBOX_DEFAULT_BATCH_SIZE) {
          break;
        }
      }
    } catch (error: unknown) {
      if (!this.isShuttingDown) {
        this.logger.warn(
          `Scheduled outbox flush failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    } finally {
      this.isFlushing = false;
    }
  }

  async flushPendingEvents(limit = OUTBOX_DEFAULT_BATCH_SIZE): Promise<{
    published: number;
    failed: number;
  }> {
    const canClaimWithSkipLocked =
      typeof (this.prisma as { $queryRaw?: unknown }).$queryRaw ===
        'function' &&
      typeof (this.prisma as { runInTransaction?: unknown })
        .runInTransaction === 'function';

    if (canClaimWithSkipLocked) {
      // Hold FOR UPDATE SKIP LOCKED locks across claim + publish + DB mark so multiple
      // concurrent relay workers claim disjoint batches and crashes roll locks back safely.
      return this.prisma.runInTransaction(async (tx) => {
        const claimed = await tx.$queryRaw<OutboxRow[]>`
          SELECT
            id,
            event_id AS "eventId",
            event_type AS "eventType",
            aggregate_id AS "aggregateId",
            payload,
            created_at AS "createdAt"
          FROM outbox_events
          WHERE published_at IS NULL
            AND retry_count < ${MAX_OUTBOX_RETRIES}
          ORDER BY created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        `;
        return this.publishAndRecordBatch(tx, claimed);
      });
    }

    const pending = await this.prisma.outboxEvent.findMany({
      where: {
        publishedAt: null,
        retryCount: { lt: MAX_OUTBOX_RETRIES },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    return this.publishAndRecordBatch(this.prisma, pending);
  }

  private async publishAndRecordBatch(
    db: OutboxDbClient,
    pending: OutboxRow[],
  ): Promise<{ published: number; failed: number }> {
    if (pending.length === 0) {
      return { published: 0, failed: 0 };
    }

    const items = pending.map((row) => ({
      row,
      event: this.toDomainEvent(row),
    }));

    const succeededIds: bigint[] = [];
    const failedItems: Array<{ row: OutboxRow; message: string }> = [];

    if (typeof this.messageBroker.publishBatch === 'function') {
      for (let i = 0; i < items.length; i += OUTBOX_BROKER_BATCH_SIZE) {
        const chunk = items.slice(i, i + OUTBOX_BROKER_BATCH_SIZE);
        try {
          await this.messageBroker.publishBatch(
            chunk.map(({ row, event }) => ({
              routingKey: row.eventType,
              event,
            })),
          );
          for (const entry of chunk) {
            succeededIds.push(entry.row.id);
          }
        } catch {
          // Fall back per-message so healthy events still succeed and only failing items retry.
          await this.publishConcurrentChunk(chunk, succeededIds, failedItems);
        }
      }
    } else {
      for (let i = 0; i < items.length; i += OUTBOX_PUBLISH_CONCURRENCY) {
        const chunk = items.slice(i, i + OUTBOX_PUBLISH_CONCURRENCY);
        await this.publishConcurrentChunk(chunk, succeededIds, failedItems);
      }
    }

    let published = 0;
    if (succeededIds.length > 0) {
      try {
        await db.outboxEvent.updateMany({
          where: { id: { in: succeededIds }, publishedAt: null },
          data: {
            publishedAt: new Date(),
            lastError: null,
          },
        });
        published = succeededIds.length;
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : 'Failed to mark outbox batch published';
        this.logger.warn(`Outbox publish mark failed; events remain pending for recovery: ${message}`);
      }
    }

    for (let i = 0; i < failedItems.length; i += OUTBOX_PUBLISH_CONCURRENCY) {
      const chunk = failedItems.slice(i, i + OUTBOX_PUBLISH_CONCURRENCY);
      await Promise.all(
        chunk.map(({ row, message }) =>
          db.outboxEvent.update({
            where: { id: row.id },
            data: {
              retryCount: { increment: 1 },
              lastError: message.slice(0, 500),
            },
          }),
        ),
      );
    }

    return {
      published,
      failed: failedItems.length + (succeededIds.length - published),
    };
  }

  private async publishConcurrentChunk(
    chunk: ReadonlyArray<{ row: OutboxRow; event: PayLinkDomainEvent }>,
    succeededIds: bigint[],
    failedItems: Array<{ row: OutboxRow; message: string }>,
  ): Promise<void> {
    const outcomes = await Promise.allSettled(
      chunk.map(({ row, event }) =>
        this.messageBroker.publish(row.eventType, event),
      ),
    );

    outcomes.forEach((outcome, index) => {
      const { row } = chunk[index];
      if (outcome.status === 'fulfilled') {
        succeededIds.push(row.id);
        return;
      }
      const reason: unknown = outcome.reason;
      const message =
        reason instanceof Error ? reason.message : 'Broker publish failed';
      this.logger.warn(
        `Failed to publish outbox event ${row.eventId} (${row.eventType}): ${message}`,
      );
      failedItems.push({ row, message });
    });
  }

  private toDomainEvent(row: OutboxRow): PayLinkDomainEvent {
    return {
      eventId: row.eventId,
      eventType: row.eventType,
      aggregateId: row.aggregateId,
      occurredAt: row.createdAt.toISOString(),
      payload:
        row.payload &&
        typeof row.payload === 'object' &&
        !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {},
    };
  }
}
