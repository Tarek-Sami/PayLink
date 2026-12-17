import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  MESSAGE_BROKER,
  type MessageBrokerPort,
  type PayLinkDomainEvent,
} from './messaging.types';
import { MAX_OUTBOX_RETRIES } from './rabbitmq.constants';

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

  @Cron(CronExpression.EVERY_5_SECONDS)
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
      await this.flushPendingEvents();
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

  async flushPendingEvents(limit = 50): Promise<{
    published: number;
    failed: number;
  }> {
    const pending = await this.prisma.outboxEvent.findMany({
      where: {
        publishedAt: null,
        retryCount: { lt: MAX_OUTBOX_RETRIES },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    let published = 0;
    let failed = 0;

    for (const row of pending) {
      const event: PayLinkDomainEvent = {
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

      try {
        await this.messageBroker.publish(row.eventType, event);
        await this.prisma.outboxEvent.updateMany({
          where: { id: row.id, publishedAt: null },
          data: {
            publishedAt: new Date(),
            lastError: null,
          },
        });
        published += 1;
      } catch (error: unknown) {
        failed += 1;
        const message =
          error instanceof Error ? error.message : 'Broker publish failed';
        this.logger.warn(
          `Failed to publish outbox event ${row.eventId} (${row.eventType}): ${message}`,
        );
        await this.prisma.outboxEvent.update({
          where: { id: row.id },
          data: {
            retryCount: { increment: 1 },
            lastError: message.slice(0, 500),
          },
        });
      }
    }

    return { published, failed };
  }
}
