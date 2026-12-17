import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import {
  AccountStatus,
  NotificationStatus,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { createTestPrismaClient } from '../../../test/helpers/test-db';
import {
  HttpEmailProvider,
  HttpPushProvider,
  HttpSmsProvider,
} from '../notifications/notification-providers';
import { NotificationTemplateService } from '../notifications/notification-templates.service';
import { NotificationsService } from '../notifications/notifications.service';
import { IdempotentConsumerService } from './idempotent-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { RabbitMqBrokerService } from './rabbitmq-broker.service';
import { NOTIFICATIONS_QUEUE } from './rabbitmq.constants';

describe('Transactional Outbox & Consumer Idempotency Reliability (PostgreSQL Integration)', () => {
  const testPrisma = createTestPrismaClient();
  const appPrisma = {
    outboxEvent: testPrisma.outboxEvent,
    consumedEvent: testPrisma.consumedEvent,
    notification: testPrisma.notification,
    user: testPrisma.user,
    auditLog: testPrisma.auditLog,
    runInTransaction: <T>(
      fn: (tx: typeof testPrisma) => Promise<T>,
    ): Promise<T> => testPrisma.$transaction((tx) => fn(tx as typeof testPrisma)),
  } as unknown as PrismaService;

  beforeAll(async () => {
    await testPrisma.$connect();
  });

  afterAll(async () => {
    await testPrisma.$disconnect();
  });

  async function createCustomer() {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const user = await testPrisma.user.create({
      data: {
        fullName: 'Outbox Test Customer',
        email: `outbox-${suffix}@paylink.test`,
        phone: `011${suffix.slice(-8).padStart(8, '0')}`,
        passwordHash: 'hashed',
        role: UserRole.CUSTOMER,
        verificationLevel: VerificationLevel.BASIC,
        accountStatus: AccountStatus.ACTIVE,
      },
    });
    await testPrisma.wallet.create({
      data: { userId: user.id, currency: 'EGP', status: WalletStatus.ACTIVE },
    });
    return user;
  }

  function makePipeline() {
    const cfg = {
      get: (key: string) =>
        ({
          RABBITMQ_ENABLED: 'false',
          NOTIFICATION_SMS_FAIL: 'false',
          NOTIFICATION_EMAIL_FAIL: 'false',
          NOTIFICATION_PUSH_FAIL: 'false',
        })[key],
    } as unknown as ConfigService;

    const broker = new RabbitMqBrokerService(cfg);
    const consumer = new IdempotentConsumerService(appPrisma);
    const notifications = new NotificationsService(
      appPrisma,
      consumer,
      new NotificationTemplateService(),
      new AuditService(appPrisma),
      new HttpSmsProvider(cfg),
      new HttpEmailProvider(cfg),
      new HttpPushProvider(cfg),
    );
    void broker.subscribe(NOTIFICATIONS_QUEUE, async (event) => {
      await notifications.handlePaymentEvent(event);
      return 'ACK';
    });

    const relay = new OutboxRelayService(appPrisma, broker);
    return { broker, relay, notifications };
  }

  it('recovers unpublished outbox events after app crash before publish and deduplicates relay-crash & concurrent-worker replays', async () => {
    const user = await createCustomer();
    const evtCrashBeforePublish = `evt-crash-pre-${randomUUID()}`;
    const evtCrashAfterPublish = `evt-crash-post-${randomUUID()}`;
    const evtConcurrent = `evt-conc-${randomUUID()}`;

    // 1. Simulate app crash BEFORE relay ran (outbox rows exist in PostgreSQL with publishedAt: null)
    const row1 = await testPrisma.outboxEvent.create({
      data: {
        eventId: evtCrashBeforePublish,
        eventType: 'payment.completed',
        aggregateId: '501',
        payload: {
          userId: user.id.toString(),
          referenceNo: 'PAY-CRASH-1',
          amount: '50.00',
          total: '52.00',
        },
      },
    });

    const { relay: recoveredRelay } = makePipeline();
    await recoveredRelay.flushPendingEvents(100);

    const refreshedRow1 = await testPrisma.outboxEvent.findUnique({
      where: { id: row1.id },
    });
    expect(refreshedRow1?.publishedAt).not.toBeNull();

    const notifAfterPreCrash = await testPrisma.notification.findMany({
      where: { eventId: evtCrashBeforePublish },
    });
    expect(notifAfterPreCrash).toHaveLength(3);
    expect(
      notifAfterPreCrash.every((n) => n.status === NotificationStatus.SENT),
    ).toBe(true);

    // 2. Simulate message published to broker, then relay crashes BEFORE marking publishedAt
    await testPrisma.outboxEvent.create({
      data: {
        eventId: evtCrashAfterPublish,
        eventType: 'payment.completed',
        aggregateId: '502',
        payload: {
          userId: user.id.toString(),
          referenceNo: 'PAY-CRASH-2',
          amount: '75.00',
          total: '77.00',
        },
      },
    });

    const { broker: crashBroker } = makePipeline();
    const crashingUpdatePrisma = {
      runInTransaction: <T>(
        fn: (tx: typeof testPrisma) => Promise<T>,
      ): Promise<T> => testPrisma.$transaction((tx) => fn(tx as typeof testPrisma)),
      outboxEvent: {
        findMany: (args?: Parameters<typeof testPrisma.outboxEvent.findMany>[0]) =>
          testPrisma.outboxEvent.findMany(args),
        updateMany: jest
          .fn<() => Promise<unknown>>()
          .mockRejectedValue(new Error('Simulated relay crash before DB mark')),
        update: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
    const crashingRelay = new OutboxRelayService(
      crashingUpdatePrisma,
      crashBroker,
    );
    await crashingRelay.flushPendingEvents(100);

    // Row was STILL unpublished in DB -> next healthy relay re-publishes it (at-least-once!)
    await recoveredRelay.flushPendingEvents(100);

    const notifsForCrashAfter = await testPrisma.notification.findMany({
      where: { eventId: evtCrashAfterPublish },
    });
    // IdempotentConsumerService + unique constraint guarantee exactly 3 (SMS/Email/Push), NOT 6!
    expect(notifsForCrashAfter).toHaveLength(3);

    // 3. Two concurrent relay workers process the exact same outbox event simultaneously
    await testPrisma.outboxEvent.create({
      data: {
        eventId: evtConcurrent,
        eventType: 'payment.completed',
        aggregateId: '503',
        payload: {
          userId: user.id.toString(),
          referenceNo: 'PAY-CONC-3',
          amount: '90.00',
          total: '92.00',
        },
      },
    });

    const { relay: worker1 } = makePipeline();
    const { relay: worker2 } = makePipeline();
    await Promise.all([
      worker1.flushPendingEvents(100),
      worker2.flushPendingEvents(100),
    ]);

    const concurrentNotifs = await testPrisma.notification.findMany({
      where: { eventId: evtConcurrent },
    });
    expect(concurrentNotifs).toHaveLength(3);

    const consumedRows = await testPrisma.consumedEvent.findMany({
      where: { eventId: evtConcurrent },
    });
    expect(consumedRows).toHaveLength(1);
  });
});
