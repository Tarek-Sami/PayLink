import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';
import {
  ConsumerAckAction,
  MessageBrokerPort,
  PayLinkDomainEvent,
  QueueMessageHandler,
} from './messaging.types';
import {
  NOTIFICATION_ROUTING_KEYS,
  NOTIFICATIONS_DLQ,
  NOTIFICATIONS_DLQ_ROUTING_KEY,
  NOTIFICATIONS_QUEUE,
  PAYLINK_DLX_EXCHANGE,
  PAYLINK_EVENTS_EXCHANGE,
  RECONCILIATION_DLQ,
  RECONCILIATION_DLQ_ROUTING_KEY,
  RECONCILIATION_QUEUE,
  RECONCILIATION_ROUTING_KEYS,
} from './rabbitmq.constants';

export type AmqpConnector = (url: string) => Promise<amqp.ChannelModel>;

@Injectable()
export class RabbitMqBrokerService
  implements MessageBrokerPort, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RabbitMqBrokerService.name);
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  private connectingPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isShuttingDown = false;
  private readonly subscribers = new Map<string, QueueMessageHandler[]>();
  private readonly deadLetters: Array<{
    queue: string;
    event: PayLinkDomainEvent;
  }> = [];
  private readonly connector: AmqpConnector;

  constructor(
    private readonly config: ConfigService,
    @Optional() connector?: AmqpConnector,
  ) {
    this.connector = connector ?? ((url: string) => amqp.connect(url));
  }

  private get enabled(): boolean {
    return this.config.get<string>('RABBITMQ_ENABLED') === 'true';
  }

  private get url(): string {
    return (
      this.config.get<string>('RABBITMQ_URL') ??
      'amqp://guest:guest@localhost:5672'
    );
  }

  private get prefetchCount(): number {
    const parsed = Number(this.config.get<string>('RABBITMQ_PREFETCH'));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 32;
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.log(
        'RABBITMQ_ENABLED != true; using in-process event bus dispatch alongside Transactional Outbox',
      );
      return;
    }

    await this.connectAndSetupTopology();
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.close();
  }

  isConnected(): boolean {
    return this.enabled ? Boolean(this.channel) : true;
  }

  getDeadLetters() {
    return [...this.deadLetters];
  }

  async connectAndSetupTopology(): Promise<void> {
    if (this.channel) {
      return;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      try {
        const conn = await this.connector(this.url);
        conn.on('error', (err: unknown) => {
          this.logger.warn(
            `RabbitMQ connection error: ${err instanceof Error ? err.message : 'unknown error'}`,
          );
          this.handleDisconnect();
        });
        conn.on('close', () => {
          this.logger.warn('RabbitMQ connection closed');
          this.handleDisconnect();
        });

        const ch = await conn.createConfirmChannel();
        ch.on('error', (err: unknown) => {
          this.logger.warn(
            `RabbitMQ channel error: ${err instanceof Error ? err.message : 'unknown error'}`,
          );
          this.channel = null;
        });
        ch.on('close', () => {
          this.channel = null;
        });

        await ch.prefetch(this.prefetchCount);

        await ch.assertExchange(PAYLINK_EVENTS_EXCHANGE, 'topic', {
          durable: true,
        });
        await ch.assertExchange(PAYLINK_DLX_EXCHANGE, 'direct', {
          durable: true,
        });

        await ch.assertQueue(NOTIFICATIONS_DLQ, { durable: true });
        await ch.bindQueue(
          NOTIFICATIONS_DLQ,
          PAYLINK_DLX_EXCHANGE,
          NOTIFICATIONS_DLQ_ROUTING_KEY,
        );

        await ch.assertQueue(NOTIFICATIONS_QUEUE, {
          durable: true,
          deadLetterExchange: PAYLINK_DLX_EXCHANGE,
          deadLetterRoutingKey: NOTIFICATIONS_DLQ_ROUTING_KEY,
        });
        for (const key of NOTIFICATION_ROUTING_KEYS) {
          await ch.bindQueue(NOTIFICATIONS_QUEUE, PAYLINK_EVENTS_EXCHANGE, key);
        }

        await ch.assertQueue(RECONCILIATION_DLQ, { durable: true });
        await ch.bindQueue(
          RECONCILIATION_DLQ,
          PAYLINK_DLX_EXCHANGE,
          RECONCILIATION_DLQ_ROUTING_KEY,
        );

        await ch.assertQueue(RECONCILIATION_QUEUE, {
          durable: true,
          deadLetterExchange: PAYLINK_DLX_EXCHANGE,
          deadLetterRoutingKey: RECONCILIATION_DLQ_ROUTING_KEY,
        });
        for (const key of RECONCILIATION_ROUTING_KEYS) {
          await ch.bindQueue(
            RECONCILIATION_QUEUE,
            PAYLINK_EVENTS_EXCHANGE,
            key,
          );
        }

        this.connection = conn;
        this.channel = ch;

        for (const [queue, handlers] of this.subscribers.entries()) {
          for (const handler of handlers) {
            await this.attachAmqpConsumer(ch, queue, handler);
          }
        }
      } finally {
        this.connectingPromise = null;
      }
    })();

    return this.connectingPromise;
  }

  async publish(routingKey: string, event: PayLinkDomainEvent): Promise<void> {
    if (!this.enabled) {
      const targetQueues = this.resolveQueuesForRoutingKey(routingKey);
      for (const queue of targetQueues) {
        await this.dispatchInProcess(queue, event);
      }
      return;
    }

    if (!this.channel) {
      await this.connectAndSetupTopology();
    }
    const ch = this.channel;
    if (!ch) {
      throw new Error('RabbitMQ channel unavailable');
    }

    const body = Buffer.from(JSON.stringify(event), 'utf8');
    ch.publish(PAYLINK_EVENTS_EXCHANGE, routingKey, body, {
      persistent: true,
      contentType: 'application/json',
      messageId: event.eventId,
      type: event.eventType,
    });
    await ch.waitForConfirms();
  }

  /**
   * Publishes a chunk of events on the shared confirm channel and waits once for
   * broker publisher confirmation across the chunk.
   */
  async publishBatch(
    items: ReadonlyArray<{ routingKey: string; event: PayLinkDomainEvent }>,
  ): Promise<void> {
    if (items.length === 0) {
      return;
    }
    if (!this.enabled) {
      for (const item of items) {
        const targetQueues = this.resolveQueuesForRoutingKey(item.routingKey);
        for (const queue of targetQueues) {
          await this.dispatchInProcess(queue, item.event);
        }
      }
      return;
    }

    if (!this.channel) {
      await this.connectAndSetupTopology();
    }
    const ch = this.channel;
    if (!ch) {
      throw new Error('RabbitMQ channel unavailable');
    }

    for (const item of items) {
      const body = Buffer.from(JSON.stringify(item.event), 'utf8');
      ch.publish(PAYLINK_EVENTS_EXCHANGE, item.routingKey, body, {
        persistent: true,
        contentType: 'application/json',
        messageId: item.event.eventId,
        type: item.event.eventType,
      });
    }
    await ch.waitForConfirms();
  }

  async subscribe(queue: string, handler: QueueMessageHandler): Promise<void> {
    const list = this.subscribers.get(queue) ?? [];
    list.push(handler);
    this.subscribers.set(queue, list);

    if (this.enabled && this.channel) {
      await this.attachAmqpConsumer(this.channel, queue, handler);
    }
  }

  async close(): Promise<void> {
    const ch = this.channel;
    const conn = this.connection;
    this.channel = null;
    this.connection = null;

    if (ch) {
      await ch.close().catch(() => undefined);
    }
    if (conn) {
      await conn.close().catch(() => undefined);
    }
  }

  private handleDisconnect(): void {
    this.channel = null;
    this.connection = null;
    if (this.isShuttingDown || !this.enabled || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isShuttingDown || !this.enabled) {
        return;
      }
      void this.connectAndSetupTopology().catch((err: unknown) => {
        this.logger.warn(
          `RabbitMQ reconnect attempt failed: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
        this.handleDisconnect();
      });
    }, 500);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  private async attachAmqpConsumer(
    channel: amqp.ConfirmChannel,
    queue: string,
    handler: QueueMessageHandler,
  ): Promise<void> {
    await channel.consume(
      queue,
      (msg) => {
        if (!msg) {
          return;
        }
        void this.handleAmqpMessage(channel, queue, msg, handler);
      },
      { noAck: false },
    );
  }

  private async handleAmqpMessage(
    channel: amqp.ConfirmChannel,
    queue: string,
    msg: amqp.ConsumeMessage,
    handler: QueueMessageHandler,
  ): Promise<void> {
    let parsed: PayLinkDomainEvent;
    try {
      parsed = JSON.parse(msg.content.toString('utf8')) as PayLinkDomainEvent;
      if (!parsed.eventId || !parsed.eventType) {
        throw new Error('Missing eventId or eventType');
      }
    } catch {
      // Poison payload goes straight to DLQ (requeue = false)
      channel.nack(msg, false, false);
      return;
    }

    try {
      const action: ConsumerAckAction = await handler(parsed);
      if (action === 'ACK') {
        channel.ack(msg);
      } else if (action === 'RETRY_REQUEUE') {
        channel.nack(msg, false, true);
      } else {
        this.deadLetters.push({ queue, event: parsed });
        channel.nack(msg, false, false);
      }
    } catch (error: unknown) {
      this.logger.warn(
        `Consumer error on ${queue} (${parsed.eventId}); dead-lettering message: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      this.deadLetters.push({ queue, event: parsed });
      channel.nack(msg, false, false);
    }
  }

  private async dispatchInProcess(
    queue: string,
    event: PayLinkDomainEvent,
  ): Promise<void> {
    const handlers = this.subscribers.get(queue) ?? [];
    for (const handler of handlers) {
      try {
        const action = await handler(event);
        if (action === 'DEAD_LETTER') {
          this.deadLetters.push({ queue, event });
        }
      } catch (error: unknown) {
        this.logger.warn(
          `In-process consumer failed for ${queue} (${event.eventId}): ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
        this.deadLetters.push({ queue, event });
      }
    }
  }

  private resolveQueuesForRoutingKey(routingKey: string): string[] {
    const queues: string[] = [];
    if ((NOTIFICATION_ROUTING_KEYS as readonly string[]).includes(routingKey)) {
      queues.push(NOTIFICATIONS_QUEUE);
    }
    if (
      (RECONCILIATION_ROUTING_KEYS as readonly string[]).includes(routingKey)
    ) {
      queues.push(RECONCILIATION_QUEUE);
    }
    return queues;
  }
}
