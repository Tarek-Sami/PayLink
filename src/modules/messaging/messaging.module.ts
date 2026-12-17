import { Global, Module } from '@nestjs/common';
import { IdempotentConsumerService } from './idempotent-consumer.service';
import { MESSAGE_BROKER } from './messaging.types';
import { OutboxRelayService } from './outbox-relay.service';
import { RabbitMqBrokerService } from './rabbitmq-broker.service';

@Global()
@Module({
  providers: [
    RabbitMqBrokerService,
    {
      provide: MESSAGE_BROKER,
      useExisting: RabbitMqBrokerService,
    },
    OutboxRelayService,
    IdempotentConsumerService,
  ],
  exports: [
    MESSAGE_BROKER,
    RabbitMqBrokerService,
    OutboxRelayService,
    IdempotentConsumerService,
  ],
})
export class MessagingModule {}
