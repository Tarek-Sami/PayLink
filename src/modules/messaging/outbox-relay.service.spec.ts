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

  it('uses publishBatch for chunks and falls back per item on batch failure', async () => {
    const outboxRows = [
      {
        id: 10n,
        eventId: 'evt-batch-1',
        eventType: 'payment.completed',
        aggregateId: '60',
        payload: { paymentId: '60' },
        createdAt: new Date('2026-12-15T12:00:00Z'),
      },
      {
        id: 11n,
        eventId: 'evt-batch-2',
        eventType: 'payment.completed',
        aggregateId: '61',
        payload: { paymentId: '61' },
        createdAt: new Date('2026-12-15T12:00:01Z'),
      },
    ];

    const updateManyMock = jest
      .fn<() => Promise<{ count: number }>>()
      .mockResolvedValue({ count: 2 });
    const updateMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const publishBatchMock = jest
      .fn<NonNullable<MessageBrokerPort['publishBatch']>>()
      .mockRejectedValueOnce(new Error('Batch confirm failed'));
    const publishMock = jest
      .fn<MessageBrokerPort['publish']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Single channel closed'));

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
        publishBatch: publishBatchMock,
        subscribe: jest.fn<MessageBrokerPort['subscribe']>(),
        isConnected: () => true,
      },
    );

    const res = await relay.flushPendingEvents(10);
    expect(res).toEqual({ published: 1, failed: 1 });
    expect(publishBatchMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: [10n] }, publishedAt: null },
      data: expect.objectContaining({ lastError: null }),
    });
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 11n },
      data: {
        retryCount: { increment: 1 },
        lastError: 'Single channel closed',
      },
    });
  });

  it('claims pending rows with FOR UPDATE SKIP LOCKED when running against Postgres', async () => {
    const claimedRows = [
      {
        id: 21n,
        eventId: 'evt-lock-1',
        eventType: 'payment.completed',
        aggregateId: '70',
        payload: { paymentId: '70' },
        createdAt: new Date('2026-12-15T12:00:00Z'),
      },
    ];
    const queryRawMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue(claimedRows);
    const updateManyMock = jest
      .fn<() => Promise<{ count: number }>>()
      .mockResolvedValue({ count: 1 });
    const publishBatchMock = jest
      .fn<NonNullable<MessageBrokerPort['publishBatch']>>()
      .mockResolvedValue(undefined);

    const txClient = {
      $queryRaw: queryRawMock,
      outboxEvent: {
        updateMany: updateManyMock,
        update: jest.fn<() => Promise<unknown>>(),
      },
    };

    const relay = new OutboxRelayService(
      {
        $queryRaw: queryRawMock,
        runInTransaction: async <T>(fn: (tx: typeof txClient) => Promise<T>) =>
          fn(txClient),
        outboxEvent: txClient.outboxEvent,
      } as unknown as PrismaService,
      {
        publish: jest.fn<MessageBrokerPort['publish']>(),
        publishBatch: publishBatchMock,
        subscribe: jest.fn<MessageBrokerPort['subscribe']>(),
        isConnected: () => true,
      },
    );

    const res = await relay.flushPendingEvents(200);
    expect(res).toEqual({ published: 1, failed: 0 });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
    expect(publishBatchMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
  });
});
