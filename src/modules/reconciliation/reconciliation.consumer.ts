import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  MESSAGE_BROKER,
  type MessageBrokerPort,
  type PayLinkDomainEvent,
} from '../messaging/messaging.types';
import { RECONCILIATION_QUEUE } from '../messaging/rabbitmq.constants';
import { ReconciliationService } from './reconciliation.service';

@Injectable()
export class ReconciliationConsumer implements OnModuleInit {
  private readonly logger = new Logger(ReconciliationConsumer.name);

  constructor(
    @Inject(MESSAGE_BROKER)
    private readonly broker: MessageBrokerPort,
    private readonly reconciliationService: ReconciliationService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.PAYLINK_WORKERS_ENABLED === 'false') {
      return;
    }
    await this.broker.subscribe(
      RECONCILIATION_QUEUE,
      async (event: PayLinkDomainEvent) => {
        try {
          await this.reconciliationService.processSettlementEvent(event);
          return 'ACK';
        } catch (error: unknown) {
          this.logger.warn(
            `Dead-lettering unprocessable settlement event ${event.eventId}: ${
              error instanceof Error ? error.message : 'unknown error'
            }`,
          );
          return 'DEAD_LETTER';
        }
      },
    );
  }
}
