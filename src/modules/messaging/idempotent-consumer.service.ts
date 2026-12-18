import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PayLinkDomainEvent } from './messaging.types';

@Injectable()
export class IdempotentConsumerService {
  private readonly logger = new Logger(IdempotentConsumerService.name);

  constructor(private readonly prisma: PrismaService) {}

  async runIdempotently<T>(
    consumerName: string,
    event: PayLinkDomainEvent,
    handler: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<{ duplicate: boolean; result?: T }> {
    try {
      const result = await this.prisma.runInTransaction(async (tx) => {
        if (typeof tx.consumedEvent.createMany === 'function') {
          const inserted = await tx.consumedEvent.createMany({
            data: [
              {
                consumerName,
                eventId: event.eventId,
                eventType: event.eventType,
              },
            ],
            skipDuplicates: true,
          });
          if (inserted.count === 0) {
            return { duplicate: true as const };
          }
        } else {
          const existing = await tx.consumedEvent.findUnique({
            where: {
              consumerName_eventId: {
                consumerName,
                eventId: event.eventId,
              },
            },
          });
          if (existing) {
            return { duplicate: true as const };
          }

          await tx.consumedEvent.create({
            data: {
              consumerName,
              eventId: event.eventId,
              eventType: event.eventType,
            },
          });
        }

        const inner = await handler(tx);
        return { duplicate: false as const, result: inner };
      });

      return result;
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          `Ignored duplicate event ${event.eventId} for consumer ${consumerName}`,
        );
        return { duplicate: true };
      }
      throw error;
    }
  }
}
