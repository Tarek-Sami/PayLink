import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PayLinkDomainEvent } from './messaging.types';
import { OutboxRelayService } from './outbox-relay.service';
import { RabbitMqBrokerService } from './rabbitmq-broker.service';
import {
  NOTIFICATIONS_DLQ,
  NOTIFICATIONS_QUEUE,
  PAYLINK_DLX_EXCHANGE,
  PAYLINK_EVENTS_EXCHANGE,
  RECONCILIATION_DLQ,
  RECONCILIATION_QUEUE,
} from './rabbitmq.constants';

const RABBIT_URL =
  process.env.RABBITMQ_TEST_URL ??
  'amqp://paylink_mq:paylink_mq_pass@127.0.0.1:5673';

function makeBroker(url = RABBIT_URL) {
  return new RabbitMqBrokerService({
    get: (key: string) =>
      ({
        RABBITMQ_ENABLED: 'true',
        RABBITMQ_URL: url,
        RABBITMQ_PREFETCH: '5',
      })[key],
  } as unknown as ConfigService);
}

async function waitForRabbitReady(url: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const conn = await amqp.connect(url);
      await conn.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Timed out waiting for RabbitMQ at ${url}`);
}

async function purgeAllTestQueues() {
  const conn = await amqp.connect(RABBIT_URL);
  const ch = await conn.createChannel();
  for (const q of [
    NOTIFICATIONS_QUEUE,
    NOTIFICATIONS_DLQ,
    RECONCILIATION_QUEUE,
    RECONCILIATION_DLQ,
  ]) {
    try {
      await ch.purgeQueue(q);
    } catch {
      // Queue might not exist before topology assertion
    }
  }
  await ch.close();
  await conn.close();
}

describe('RabbitMQ Real Broker Integration (docker-compose.test.yml)', () => {
  jest.setTimeout(60_000);

  beforeAll(async () => {
    await waitForRabbitReady(RABBIT_URL, 15_000);
    const setupBroker = makeBroker();
    await setupBroker.onModuleInit();
    await setupBroker.onModuleDestroy();
    await purgeAllTestQueues();
  });

  afterEach(async () => {
    await purgeAllTestQueues();
  });

  it('asserts durable exchanges/queues, confirms persistent publishes, handles manual ACK & NACK requeue, and routes failures to DLQ', async () => {
    const broker = makeBroker();
    await broker.onModuleInit();
    expect(broker.isConnected()).toBe(true);

    // 1. Verify real durable exchanges & queues via independent AMQP channel
    const inspectorConn = await amqp.connect(RABBIT_URL);
    const inspector = await inspectorConn.createChannel();
    await inspector.checkExchange(PAYLINK_EVENTS_EXCHANGE);
    await inspector.checkExchange(PAYLINK_DLX_EXCHANGE);
    await inspector.checkQueue(NOTIFICATIONS_QUEUE);
    await inspector.checkQueue(NOTIFICATIONS_DLQ);
    await inspector.checkQueue(RECONCILIATION_QUEUE);
    await inspector.checkQueue(RECONCILIATION_DLQ);

    // 2. Manual NACK (requeue=true) followed by manual ACK
    const receivedOrder: string[] = [];
    let attemptCount = 0;
    const ackDone = new Promise<void>((resolve) => {
      void broker.subscribe(NOTIFICATIONS_QUEUE, async (event) => {
        attemptCount += 1;
        receivedOrder.push(`${event.eventId}#${attemptCount}`);
        if (event.eventId.startsWith('ack-test') && attemptCount === 1) {
          return 'RETRY_REQUEUE';
        }
        if (event.eventId.startsWith('dlq-test')) {
          return 'DEAD_LETTER';
        }
        if (event.eventId.startsWith('ack-test') && attemptCount >= 2) {
          resolve();
        }
        return 'ACK';
      });
    });

    await broker.publish('payment.completed', {
      eventId: `ack-test-${randomUUID()}`,
      eventType: 'payment.completed',
      aggregateId: '10',
      occurredAt: new Date().toISOString(),
      payload: { paymentId: '10' },
    });
    await ackDone;
    expect(receivedOrder.length).toBeGreaterThanOrEqual(2);

    // 3. DEAD_LETTER + malformed poison payload -> DLX -> paylink.notifications.dlq
    const dlqEventId = `dlq-test-${randomUUID()}`;
    await broker.publish('payment.failed', {
      eventId: dlqEventId,
      eventType: 'payment.failed',
      aggregateId: '11',
      occurredAt: new Date().toISOString(),
      payload: { paymentId: '11' },
    });
    inspector.sendToQueue(NOTIFICATIONS_QUEUE, Buffer.from('{bad-json-poison'));

    let dlqMessages = 0;
    const deadline = Date.now() + 5000;
    const dlqBodies: string[] = [];
    while (Date.now() < deadline && dlqBodies.length < 2) {
      const msg = await inspector.get(NOTIFICATIONS_DLQ, { noAck: true });
      if (msg) {
        dlqMessages += 1;
        dlqBodies.push(msg.content.toString('utf8'));
      } else {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(dlqMessages).toBe(2);
    expect(dlqBodies.some((b) => b.includes(dlqEventId))).toBe(true);
    expect(dlqBodies.some((b) => b.includes('{bad-json-poison'))).toBe(true);

    await inspector.close();
    await inspectorConn.close();
    await broker.onModuleDestroy();
  });

  it('preserves persistent messages across RabbitMQ restart and recovers OutboxRelayService after unavailability', async () => {
    const producer = makeBroker();
    await producer.onModuleInit();

    const persistedId = `persist-restart-${randomUUID()}`;
    await producer.publish('payment.unknown', {
      eventId: persistedId,
      eventType: 'payment.unknown',
      aggregateId: '88',
      occurredAt: new Date().toISOString(),
      payload: { paymentId: '88', status: 'UNKNOWN' },
    });

    const checkConn = await amqp.connect(RABBIT_URL);
    const checkCh = await checkConn.createChannel();
    const beforeRestart = await checkCh.checkQueue(NOTIFICATIONS_QUEUE);
    expect(beforeRestart.messageCount).toBeGreaterThanOrEqual(1);
    await checkCh.close();
    await checkConn.close();
    await producer.onModuleDestroy();

    // Verify OutboxRelayService handles unreachable broker cleanly without losing outbox row
    const unreachableBroker = makeBroker(
      'amqp://paylink_mq:paylink_mq_pass@127.0.0.1:59999',
    );
    const updateMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const updateManyMock = jest
      .fn<() => Promise<{ count: number }>>()
      .mockResolvedValue({ count: 1 });
    const pendingRow = {
      id: 901n,
      eventId: `relay-rec-${randomUUID()}`,
      eventType: 'payment.completed',
      aggregateId: '901',
      payload: { paymentId: '901', status: 'COMPLETED' },
      createdAt: new Date(),
    };

    const prismaRelayMock = {
      outboxEvent: {
        findMany: jest
          .fn<() => Promise<unknown[]>>()
          .mockResolvedValue([pendingRow]),
        update: updateMock,
        updateMany: updateManyMock,
      },
    } as unknown as PrismaService;

    const failedRelay = new OutboxRelayService(
      prismaRelayMock,
      unreachableBroker,
    );
    const failedRun = await failedRelay.flushPendingEvents();
    expect(failedRun).toEqual({ published: 0, failed: 1 });
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).not.toHaveBeenCalled();

    // Restart real RabbitMQ container and verify persistent message survival + consumer & relay recovery
    execSync('docker compose -f docker-compose.test.yml restart rabbitmq-test', {
      stdio: 'pipe',
    });
    await waitForRabbitReady(RABBIT_URL, 30_000);

    const recoveredBroker = makeBroker();
    const seenIds: string[] = [];
    const expectedIds = new Set([persistedId, pendingRow.eventId]);

    const bothDelivered = new Promise<void>((resolve) => {
      void recoveredBroker.subscribe(
        NOTIFICATIONS_QUEUE,
        async (event: PayLinkDomainEvent) => {
          seenIds.push(event.eventId);
          if ([...expectedIds].every((id) => seenIds.includes(id))) {
            resolve();
          }
          return 'ACK';
        },
      );
    });

    await recoveredBroker.onModuleInit();

    // Flush the previously failed outbox row once broker recovered
    const recoveredRelay = new OutboxRelayService(
      prismaRelayMock,
      recoveredBroker,
    );
    const okRun = await recoveredRelay.flushPendingEvents();
    expect(okRun).toEqual({ published: 1, failed: 0 });
    expect(updateManyMock).toHaveBeenCalledTimes(1);

    await bothDelivered;
    expect(seenIds).toContain(persistedId);
    expect(seenIds).toContain(pendingRow.eventId);

    await recoveredBroker.onModuleDestroy();
  });
});
