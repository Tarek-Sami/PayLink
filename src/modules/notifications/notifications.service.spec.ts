import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import express from 'express';
import {
  Notification,
  NotificationChannel,
  NotificationStatus,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { IdempotentConsumerService } from '../messaging/idempotent-consumer.service';
import {
  HttpSmsProvider,
  NotificationProviderPort,
} from './notification-providers';
import { NotificationTemplateService } from './notification-templates.service';
import {
  MAX_NOTIFICATION_RETRIES,
  NotificationsService,
} from './notifications.service';

describe('NotificationsService (Outbox Observer, Templates & Retries)', () => {
  const templates = new NotificationTemplateService();

  function setup(options?: { smsFails?: boolean }) {
    const notifications = new Map<bigint, Notification>();
    const consumed = new Set<string>();
    let nextId = 1n;

    const smsSend = options?.smsFails
      ? jest
          .fn<NotificationProviderPort['send']>()
          .mockRejectedValue(new Error('SMS gateway HTTP 503 outage'))
      : jest
          .fn<NotificationProviderPort['send']>()
          .mockResolvedValue(undefined);
    const emailSend = jest
      .fn<NotificationProviderPort['send']>()
      .mockResolvedValue(undefined);
    const pushSend = jest
      .fn<NotificationProviderPort['send']>()
      .mockResolvedValue(undefined);
    const auditRecord = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const prismaMock = {
      notification: {
        create: jest
          .fn<(args: { data: Partial<Notification> }) => Promise<Notification>>()
          .mockImplementation(async ({ data }) => {
            const row: Notification = {
              id: nextId++,
              eventId: data.eventId ?? null,
              paymentId: data.paymentId ?? null,
              userId: data.userId ?? 1n,
              channel: data.channel!,
              templateKey: data.templateKey!,
              recipient: data.recipient!,
              body: data.body!,
              status: data.status ?? NotificationStatus.PENDING,
              retryCount: data.retryCount ?? 0,
              nextRetryAt: data.nextRetryAt ?? null,
              lastError: data.lastError ?? null,
              createdAt: new Date(),
              sentAt: null,
            };
            notifications.set(row.id, row);
            return { ...row };
          }),
        update: jest
          .fn<
            (args: {
              where: { id: bigint };
              data: Partial<Notification>;
            }) => Promise<Notification>
          >()
          .mockImplementation(async ({ where, data }) => {
            const cur = notifications.get(where.id)!;
            const updated: Notification = {
              ...cur,
              ...data,
            };
            notifications.set(where.id, updated);
            return { ...updated };
          }),
        updateMany: jest
          .fn<() => Promise<{ count: number }>>()
          .mockResolvedValue({ count: 1 }),
        findMany: jest
          .fn<() => Promise<Notification[]>>()
          .mockImplementation(async () =>
            [...notifications.values()].filter(
              (n) =>
                (n.status === NotificationStatus.PENDING ||
                  n.status === NotificationStatus.RETRYING) &&
                n.retryCount < MAX_NOTIFICATION_RETRIES,
            ),
          ),
        findUnique: jest
          .fn<(args: { where: { id: bigint } }) => Promise<Notification | null>>()
          .mockImplementation(async ({ where }) =>
            notifications.get(where.id)
              ? { ...notifications.get(where.id)! }
              : null,
          ),
      },
      user: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          id: 5n,
          email: 'tarek@example.com',
          phone: '01099998888',
        }),
      },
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
          .mockImplementation(async ({ where }) =>
            consumed.has(
              `${where.consumerName_eventId.consumerName}:${where.consumerName_eventId.eventId}`,
            )
              ? { id: 1n }
              : null,
          ),
        create: jest
          .fn<
            (args: {
              data: { consumerName: string; eventId: string };
            }) => Promise<unknown>
          >()
          .mockImplementation(async ({ data }) => {
            consumed.add(`${data.consumerName}:${data.eventId}`);
            return { id: 1n };
          }),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn(prismaMock),
      ),
    } as unknown as PrismaService;

    const idempotent = new IdempotentConsumerService(prismaMock);
    const service = new NotificationsService(
      prismaMock,
      idempotent,
      templates,
      { record: auditRecord } as unknown as AuditService,
      { send: smsSend },
      { send: emailSend },
      { send: pushSend },
    );

    return {
      service,
      notifications,
      smsSend,
      emailSend,
      pushSend,
      auditRecord,
    };
  }

  it('dispatches SMS, Email, and Push notifications once and ignores duplicate RabbitMQ events', async () => {
    const { service, smsSend, emailSend, pushSend, notifications } = setup();

    const event = {
      eventId: 'evt-notif-1',
      eventType: 'payment.completed',
      aggregateId: '10',
      occurredAt: new Date().toISOString(),
      payload: {
        paymentId: '10',
        referenceNo: 'PAY-10',
        userId: '5',
        status: 'COMPLETED',
        amount: '100.00',
        total: '102.00',
      },
    };

    const first = await service.handlePaymentEvent(event);
    expect(first).toEqual({ duplicate: false, dispatched: 3 });
    expect(smsSend).toHaveBeenCalledTimes(1);
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(pushSend).toHaveBeenCalledTimes(1);

    // Duplicate delivery of the exact same event must NOT create/send again
    const second = await service.handlePaymentEvent(event);
    expect(second).toEqual({ duplicate: true, dispatched: 0 });
    expect(smsSend).toHaveBeenCalledTimes(1);
    expect(notifications.size).toBe(3);
  });

  it('Hard Case 5: retries SMS outage independently and marks UNDELIVERED after max retries without affecting email/push or payment', async () => {
    const { service, notifications, smsSend, emailSend, auditRecord } = setup({
      smsFails: true,
    });

    await service.handlePaymentEvent({
      eventId: 'evt-outage-1',
      eventType: 'payment.completed',
      aggregateId: '20',
      occurredAt: new Date().toISOString(),
      payload: {
        paymentId: '20',
        referenceNo: 'PAY-20',
        userId: '5',
        status: 'COMPLETED',
        amount: '50.00',
        total: '52.00',
      },
    });

    // Email & Push succeeded immediately; SMS entered RETRYING (attempt 1 of 3)
    const smsFirst = [...notifications.values()].find(
      (n) => n.channel === NotificationChannel.SMS,
    )!;
    expect(smsFirst.status).toBe(NotificationStatus.RETRYING);
    expect(smsFirst.retryCount).toBe(1);
    expect(emailSend).toHaveBeenCalledTimes(1);

    // Retry attempt #2
    await service.processDueRetries(new Date(Date.now() + 100_000));
    const smsSecond = notifications.get(smsFirst.id)!;
    expect(smsSecond.status).toBe(NotificationStatus.RETRYING);
    expect(smsSecond.retryCount).toBe(2);

    // Retry attempt #3 -> Exhausted -> UNDELIVERED + Audit
    await service.processDueRetries(new Date(Date.now() + 200_000));
    const smsFinal = notifications.get(smsFirst.id)!;
    expect(smsFinal.status).toBe(NotificationStatus.UNDELIVERED);
    expect(smsFinal.retryCount).toBe(3);
    expect(smsFinal.lastError).toContain('SMS gateway HTTP 503 outage');
    expect(smsSend).toHaveBeenCalledTimes(3);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'NOTIFICATION_UNDELIVERED' }),
    );
  });

  it('includes refusal reason in payment.failed templates and processing notice in payment.unknown templates', () => {
    const failedMsgs = templates.renderForEvent('payment.failed', {
      referenceNo: 'PAY-WTR-1',
      total: '87.00',
      failureReason: 'AQUA_ERR_OVERPAYMENT: Paid amount exceeds bill',
    });
    const smsFailed = failedMsgs.find(
      (m) => m.channel === NotificationChannel.SMS,
    )!;
    expect(smsFailed.body).toContain('AQUA_ERR_OVERPAYMENT');
    expect(smsFailed.body).toContain('released');

    const unknownMsgs = templates.renderForEvent('payment.unknown', {
      referenceNo: 'PAY-ELC-1',
      total: '128.00',
    });
    const smsUnknown = unknownMsgs.find(
      (m) => m.channel === NotificationChannel.SMS,
    )!;
    expect(smsUnknown.body).toContain('still processing');
    expect(smsUnknown.body).toContain('held');
  });

  it('recovers stranded PENDING notifications after worker crash and skips concurrent retry claims', async () => {
    const { service, notifications, smsSend } = setup();

    // Simulate worker crash AFTER DB commit of PENDING row, BEFORE provider.send ran
    const stranded: Notification = {
      id: 400n,
      eventId: 'evt-worker-crash-1',
      paymentId: 90n,
      userId: 5n,
      channel: NotificationChannel.SMS,
      templateKey: 'PAYMENT_COMPLETED_SMS',
      recipient: '01099998888',
      body: 'Recovered payment SMS',
      status: NotificationStatus.PENDING,
      retryCount: 0,
      nextRetryAt: new Date(Date.now() - 1000),
      lastError: null,
      createdAt: new Date(),
      sentAt: null,
    };
    notifications.set(stranded.id, stranded);

    const retriedCount = await service.processDueRetries(new Date());
    expect(retriedCount).toBe(1);
    expect(smsSend).toHaveBeenCalledTimes(1);
    expect(notifications.get(400n)?.status).toBe(NotificationStatus.SENT);

    // Concurrent retry worker losing updateMany claim does NOT resend
    const lostClaimPrisma = {
      notification: {
        updateMany: jest
          .fn<() => Promise<{ count: number }>>()
          .mockResolvedValue({ count: 0 }),
      },
    } as unknown as PrismaService;
    const lostClaimSend = jest.fn<NotificationProviderPort['send']>();
    const lostService = new NotificationsService(
      lostClaimPrisma,
      {} as IdempotentConsumerService,
      templates,
      {} as AuditService,
      { send: lostClaimSend },
      { send: jest.fn<NotificationProviderPort['send']>() },
      { send: jest.fn<NotificationProviderPort['send']>() },
    );
    await lostService.attemptSend({
      ...stranded,
      status: NotificationStatus.PENDING,
    });
    expect(lostClaimSend).not.toHaveBeenCalled();
  });

  it('handles HTTP webhook timeout and outage followed by provider recovery', async () => {
    let mode: 'DELAY' | 'OUTAGE_503' | 'OK' = 'DELAY';
    const webhookApp = express();
    webhookApp.use(express.json());
    webhookApp.post('/sms', async (_req, res) => {
      if (mode === 'DELAY') {
        await new Promise((r) => setTimeout(r, 400));
      }
      if (mode === 'OUTAGE_503') {
        res.status(503).json({ error: 'Provider down' });
        return;
      }
      res.status(200).json({ ok: true });
    });

    let srv: Server;
    let smsUrl = '';
    await new Promise<void>((resolve) => {
      srv = webhookApp.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as AddressInfo;
        smsUrl = `http://127.0.0.1:${addr.port}/sms`;
        resolve();
      });
    });

    try {
      const realHttpSms = new HttpSmsProvider({
        get: (key: string) =>
          ({
            NOTIFICATION_SMS_WEBHOOK_URL: smsUrl,
            NOTIFICATION_TIMEOUT_MS: '150',
            NOTIFICATION_SMS_FAIL: 'false',
          })[key],
      } as unknown as ConfigService);

      const emailOk = jest
        .fn<NotificationProviderPort['send']>()
        .mockResolvedValue(undefined);
      const pushOk = jest
        .fn<NotificationProviderPort['send']>()
        .mockResolvedValue(undefined);

      const base = setup();
      const customService = new NotificationsService(
        (
          base.service as unknown as {
            prisma: PrismaService;
          }
        ).prisma,
        new IdempotentConsumerService(
          (
            base.service as unknown as {
              prisma: PrismaService;
            }
          ).prisma,
        ),
        templates,
        {
          record: base.auditRecord,
        } as unknown as AuditService,
        realHttpSms,
        { send: emailOk },
        { send: pushOk },
      );

      // 1. Timeout on initial delivery -> RETRYING (not SENT, payment unaffected)
      await customService.handlePaymentEvent({
        eventId: 'evt-http-timeout-1',
        eventType: 'payment.completed',
        aggregateId: '50',
        occurredAt: new Date().toISOString(),
        payload: {
          paymentId: '50',
          referenceNo: 'PAY-50',
          userId: '5',
          amount: '50.00',
          total: '52.00',
        },
      });
      const smsAfterTimeout = [...base.notifications.values()].find(
        (n) => n.channel === NotificationChannel.SMS,
      )!;
      expect(smsAfterTimeout.status).toBe(NotificationStatus.RETRYING);
      expect(smsAfterTimeout.retryCount).toBe(1);

      // 2. HTTP 503 outage on retry #2
      mode = 'OUTAGE_503';
      await customService.attemptSend(smsAfterTimeout);
      const smsAfter503 = base.notifications.get(smsAfterTimeout.id)!;
      expect(smsAfter503.status).toBe(NotificationStatus.RETRYING);
      expect(smsAfter503.retryCount).toBe(2);
      expect(smsAfter503.lastError).toContain('503');

      // 3. Provider recovers (HTTP 200 OK) on retry #3 -> SENT
      mode = 'OK';
      await customService.attemptSend(smsAfter503);
      const smsRecovered = base.notifications.get(smsAfterTimeout.id)!;
      expect(smsRecovered.status).toBe(NotificationStatus.SENT);
      expect(smsRecovered.sentAt).not.toBeNull();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
