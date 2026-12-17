import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import type * as amqp from 'amqplib';
import { RabbitMqBrokerService } from './rabbitmq-broker.service';
import {
  NOTIFICATIONS_DLQ,
  NOTIFICATIONS_QUEUE,
  PAYLINK_DLX_EXCHANGE,
  PAYLINK_EVENTS_EXCHANGE,
  RECONCILIATION_DLQ,
  RECONCILIATION_QUEUE,
} from './rabbitmq.constants';

describe('RabbitMqBrokerService', () => {
  it('asserts durable exchanges, queues, DLQs, publisher confirms, and dead-letters rejected messages', async () => {
    let capturedConsumer: ((msg: amqp.ConsumeMessage | null) => void) | null =
      null;

    const assertExchange = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const assertQueue = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const bindQueue = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const prefetch = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const publish = jest.fn<() => boolean>().mockReturnValue(true);
    const waitForConfirms = jest.fn<() => Promise<void>>().mockResolvedValue();
    const ack = jest.fn();
    const nack = jest.fn();
    const consume = jest
      .fn<
        (
          queue: string,
          cb: (msg: amqp.ConsumeMessage | null) => void,
        ) => Promise<unknown>
      >()
      .mockImplementation(async (_q, cb) => {
        capturedConsumer = cb;
        return { consumerTag: 'ctag-1' };
      });
    const closeChannel = jest.fn<() => Promise<void>>().mockResolvedValue();
    const closeConn = jest.fn<() => Promise<void>>().mockResolvedValue();

    const mockChannel = {
      on: jest.fn(),
      assertExchange,
      assertQueue,
      bindQueue,
      prefetch,
      publish,
      waitForConfirms,
      consume,
      ack,
      nack,
      close: closeChannel,
    };

    const connector = jest.fn<() => Promise<amqp.ChannelModel>>().mockResolvedValue({
      on: jest.fn(),
      createConfirmChannel: jest
        .fn<() => Promise<unknown>>()
        .mockResolvedValue(mockChannel),
      close: closeConn,
    } as unknown as amqp.ChannelModel);

    const broker = new RabbitMqBrokerService(
      {
        get: (key: string) =>
          ({
            RABBITMQ_ENABLED: 'true',
            RABBITMQ_URL: 'amqp://localhost:5672',
            RABBITMQ_PREFETCH: '5',
          })[key],
      } as unknown as ConfigService,
      connector,
    );

    const handler = jest
      .fn<() => Promise<'ACK' | 'DEAD_LETTER'>>()
      .mockResolvedValueOnce('ACK')
      .mockResolvedValueOnce('DEAD_LETTER');

    await broker.subscribe(NOTIFICATIONS_QUEUE, handler);
    await broker.onModuleInit();

    expect(assertExchange).toHaveBeenCalledWith(
      PAYLINK_EVENTS_EXCHANGE,
      'topic',
      { durable: true },
    );
    expect(assertExchange).toHaveBeenCalledWith(PAYLINK_DLX_EXCHANGE, 'direct', {
      durable: true,
    });
    expect(assertQueue).toHaveBeenCalledWith(NOTIFICATIONS_DLQ, {
      durable: true,
    });
    expect(assertQueue).toHaveBeenCalledWith(RECONCILIATION_DLQ, {
      durable: true,
    });
    expect(assertQueue).toHaveBeenCalledWith(
      NOTIFICATIONS_QUEUE,
      expect.objectContaining({
        durable: true,
        deadLetterExchange: PAYLINK_DLX_EXCHANGE,
      }),
    );
    expect(assertQueue).toHaveBeenCalledWith(
      RECONCILIATION_QUEUE,
      expect.objectContaining({
        durable: true,
        deadLetterExchange: PAYLINK_DLX_EXCHANGE,
      }),
    );
    expect(prefetch).toHaveBeenCalledWith(5);

    await broker.publish('payment.completed', {
      eventId: 'evt-1',
      eventType: 'payment.completed',
      aggregateId: '10',
      occurredAt: '2026-12-15T12:00:00.000Z',
      payload: { paymentId: '10' },
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(waitForConfirms).toHaveBeenCalledTimes(1);

    // Simulate incoming valid message -> ACK
    const validMsg = {
      content: Buffer.from(
        JSON.stringify({
          eventId: 'evt-1',
          eventType: 'payment.completed',
          aggregateId: '10',
          occurredAt: '2026-12-15T12:00:00.000Z',
          payload: {},
        }),
      ),
    } as amqp.ConsumeMessage;
    capturedConsumer?.(validMsg);
    await new Promise((r) => setTimeout(r, 20));
    expect(ack).toHaveBeenCalledWith(validMsg);

    // Simulate consumer returning DEAD_LETTER -> nack(..., false, false)
    const dlqMsg = {
      content: Buffer.from(
        JSON.stringify({
          eventId: 'evt-2',
          eventType: 'payment.failed',
          aggregateId: '11',
          occurredAt: '2026-12-15T12:00:00.000Z',
          payload: {},
        }),
      ),
    } as amqp.ConsumeMessage;
    capturedConsumer?.(dlqMsg);
    await new Promise((r) => setTimeout(r, 20));
    expect(nack).toHaveBeenCalledWith(dlqMsg, false, false);
    expect(broker.getDeadLetters()).toHaveLength(1);

    await broker.onModuleDestroy();
    expect(closeChannel).toHaveBeenCalled();
    expect(closeConn).toHaveBeenCalled();
  });
});
