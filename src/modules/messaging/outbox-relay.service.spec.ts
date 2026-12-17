import { jest } from '@jest/globals';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MessageBrokerPort } from './messaging.types';
import { OutboxRelayService } from './outbox-relay.service';

describe('OutboxRelayService', () => {
  it('publishes pending outbox events reliably and marks publishedAt without altering payment state', async () => {
    const outboxRows = [
      {
        id: 1n,
        eventId: 'evt-out-1',
        eventType: 'payment.completed',
        aggregateId: '50',
        payload: { paymentId: '50', status: 'COMPLETED' },
        createdAt: new Date('2026-12-15T12:00:00Z'),
      },
    ];

    const updateManyMock = jest
      .fn<() => Promise<{ count: number }>>()
      .mockResolvedValue({ count: 1 });
    const updateMock = jest.fn<() => Promise<unknown>>();
    const publishMock = jest
      .fn<MessageBrokerPort['publish']>()
      .mockResolvedValue(undefined);

    const relay = new OutboxRelayService(
      {
        outboxEvent: {
          findMany: jest
            .fn<() => Promise<unknown[]>>()
            .mockResolvedValue(outboxRows),
          updateMany: updateManyMock,
          update: updateMock,
        },
      } as unknown as PrismaService,
      {
        publish: publishMock,
        subscribe: jest.fn<MessageBrokerPort['subscribe']>(),
        isConnected: () => true,
      },
    );

    const res = await relay.flushPendingEvents();
    expect(res).toEqual({ published: 1, failed: 0 });
    expect(publishMock).toHaveBeenCalledWith('payment.completed', {
      eventId: 'evt-out-1',
      eventType: 'payment.completed',
      aggregateId: '50',
      occurredAt: '2026-12-15T12:00:00.000Z',
      payload: { paymentId: '50', status: 'COMPLETED' },
    });
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('retains unpublished events and increments retryCount when RabbitMQ publish fails', async () => {
    const updateManyMock = jest.fn<() => Promise<{ count: number }>>();
    const updateMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const publishMock = jest
      .fn<MessageBrokerPort['publish']>()
      .mockRejectedValue(new Error('AMQP broker connection lost'));

    const relay = new OutboxRelayService(
      {
        outboxEvent: {
          findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
            {
              id: 2n,
              eventId: 'evt-out-2',
              eventType: 'payment.failed',
              aggregateId: '51',
              payload: { paymentId: '51', status: 'FAILED' },
              createdAt: new Date(),
            },
          ]),
          updateMany: updateManyMock,
          update: updateMock,
        },
      } as unknown as PrismaService,
      {
        publish: publishMock,
        subscribe: jest.fn<MessageBrokerPort['subscribe']>(),
        isConnected: () => false,
      },
    );

    const res = await relay.flushPendingEvents();
    expect(res).toEqual({ published: 0, failed: 1 });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 2n },
      data: {
        retryCount: { increment: 1 },
        lastError: 'AMQP broker connection lost',
      },
    });
  });
});
