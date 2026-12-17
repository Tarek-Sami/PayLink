import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  MESSAGE_BROKER,
  type MessageBrokerPort,
  type PayLinkDomainEvent,
} from '../messaging/messaging.types';
import { NOTIFICATIONS_QUEUE } from '../messaging/rabbitmq.constants';
import { NotificationsService } from './notifications.service';

@Injectable()
export class NotificationsConsumer implements OnModuleInit {
  private readonly logger = new Logger(NotificationsConsumer.name);

  constructor(
    @Inject(MESSAGE_BROKER)
    private readonly broker: MessageBrokerPort,
    private readonly notificationsService: NotificationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.PAYLINK_WORKERS_ENABLED === 'false') {
      return;
    }
    await this.broker.subscribe(
      NOTIFICATIONS_QUEUE,
      async (event: PayLinkDomainEvent) => {
        try {
          await this.notificationsService.handlePaymentEvent(event);
          return 'ACK';
        } catch (error: unknown) {
          this.logger.warn(
            `Dead-lettering unprocessable notification event ${event.eventId}: ${
              error instanceof Error ? error.message : 'unknown error'
            }`,
          );
          return 'DEAD_LETTER';
        }
      },
    );
  }
}
