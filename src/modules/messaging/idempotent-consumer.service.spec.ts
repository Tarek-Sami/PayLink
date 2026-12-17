import { jest } from '@jest/globals';
import { Prisma } from '../../../generated/prisma';
import { PrismaService } from '../../common/prisma/prisma.service';
import { IdempotentConsumerService } from './idempotent-consumer.service';

describe('IdempotentConsumerService', () => {
  it('processes an event once and ignores duplicate eventId deliveries', async () => {
    const processed = new Set<string>();
    const sideEffect = jest.fn<() => Promise<string>>().mockResolvedValue('ok');

    const service = new IdempotentConsumerService({
      runInTransaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          consumedEvent: {
            findUnique: jest
              .fn<
                (args: {
                  where: {
                    consumerName_eventId: {
                      consumerName: string;
                      eventId: string;
                    };
                  };
                }) => Promise<unknown>
              >()
              .mockImplementation(async ({ where }) => {
                const k = `${where.consumerName_eventId.consumerName}:${where.consumerName_eventId.eventId}`;
                return processed.has(k) ? { id: 1n } : null;
              }),
            create: jest
              .fn<
                (args: {
                  data: { consumerName: string; eventId: string };
                }) => Promise<unknown>
              >()
              .mockImplementation(async ({ data }) => {
                processed.add(`${data.consumerName}:${data.eventId}`);
                return { id: 1n };
              }),
          },
        }),
      ),
    } as unknown as PrismaService);

    const event = {
      eventId: 'evt-idem-1',
      eventType: 'payment.completed',
      aggregateId: '50',
      occurredAt: new Date().toISOString(),
      payload: {},
    };

    const first = await service.runIdempotently(
      'notifications-worker',
      event,
      () => sideEffect(),
    );
    expect(first).toEqual({ duplicate: false, result: 'ok' });

    const second = await service.runIdempotently(
      'notifications-worker',
      event,
      () => sideEffect(),
    );
    expect(second).toEqual({ duplicate: true });
    expect(sideEffect).toHaveBeenCalledTimes(1);
  });

  it('returns duplicate: true gracefully when concurrent transaction raises P2002', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });
    const service = new IdempotentConsumerService({
      runInTransaction: jest.fn<() => Promise<unknown>>().mockRejectedValue(p2002),
    } as unknown as PrismaService);

    const res = await service.runIdempotently(
      'notifications-worker',
      {
        eventId: 'evt-race',
        eventType: 'payment.completed',
        aggregateId: '50',
        occurredAt: new Date().toISOString(),
        payload: {},
      },
      async () => 'done',
    );
    expect(res).toEqual({ duplicate: true });
  });
});
