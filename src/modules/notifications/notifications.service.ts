import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  Notification,
  NotificationChannel,
  NotificationStatus,
  UserRole,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { IdempotentConsumerService } from '../messaging/idempotent-consumer.service';
import { PayLinkDomainEvent } from '../messaging/messaging.types';
import { ListNotificationsQueryDto } from './dto/notifications.dto';
import {
  EMAIL_PROVIDER,
  type NotificationProviderPort,
  PUSH_PROVIDER,
  SMS_PROVIDER,
} from './notification-providers';
import { NotificationTemplateService } from './notification-templates.service';

export const NOTIFICATION_CONSUMER_NAME = 'notifications-worker';
export const NOTIFICATION_RETRY_BACKOFF_MS = [5_000, 30_000, 60_000] as const;
export const MAX_NOTIFICATION_RETRIES = NOTIFICATION_RETRY_BACKOFF_MS.length;

@Injectable()
export class NotificationsService implements OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private isRetrying = false;
  private isShuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotentConsumer: IdempotentConsumerService,
    private readonly templates: NotificationTemplateService,
    private readonly auditService: AuditService,
    @Inject(SMS_PROVIDER)
    private readonly smsProvider: NotificationProviderPort,
    @Inject(EMAIL_PROVIDER)
    private readonly emailProvider: NotificationProviderPort,
    @Inject(PUSH_PROVIDER)
    private readonly pushProvider: NotificationProviderPort,
  ) {}

  onModuleDestroy(): void {
    this.isShuttingDown = true;
  }

  async handlePaymentEvent(event: PayLinkDomainEvent): Promise<{
    duplicate: boolean;
    dispatched: number;
  }> {
    const rawUserId = event.payload.userId;
    if (typeof rawUserId !== 'string' || !/^\d+$/.test(rawUserId)) {
      throw new BadRequestException(
        `Notification event ${event.eventId} missing valid userId`,
      );
    }
    const userId = BigInt(rawUserId);

    const rawPaymentId = event.payload.paymentId;
    const paymentId =
      typeof rawPaymentId === 'string' && /^\d+$/.test(rawPaymentId)
        ? BigInt(rawPaymentId)
        : null;

    const rendered = this.templates.renderForEvent(
      event.eventType,
      event.payload,
    );
    if (rendered.length === 0) {
      return { duplicate: false, dispatched: 0 };
    }

    const createdNotifications: Notification[] = [];

    const outcome = await this.idempotentConsumer.runIdempotently(
      NOTIFICATION_CONSUMER_NAME,
      event,
      async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, phone: true },
        });
        if (!user) {
          return { rows: [] as Notification[], supportsBatch: false };
        }

        const now = new Date();
        const supportsBatch =
          typeof tx.notification.createManyAndReturn === 'function';
        const leaseUntil = new Date(now.getTime() + 30_000);
        const rowsToCreate = rendered.flatMap((msg) => {
          const recipient = this.resolveRecipient(msg.channel, user);
          if (!recipient) {
            return [];
          }
          return [
            {
              eventId: event.eventId,
              paymentId,
              userId,
              channel: msg.channel,
              templateKey: msg.templateKey,
              recipient,
              body: msg.body,
              status: NotificationStatus.PENDING,
              nextRetryAt: supportsBatch ? leaseUntil : now,
            },
          ];
        });

        if (rowsToCreate.length === 0) {
          return { rows: [] as Notification[], supportsBatch };
        }

        if (supportsBatch) {
          const rows = await tx.notification.createManyAndReturn({
            data: rowsToCreate,
          });
          return { rows, supportsBatch: true };
        }

        const created: Notification[] = [];
        for (const rowData of rowsToCreate) {
          const row = await tx.notification.create({ data: rowData });
          created.push(row);
        }
        return { rows: created, supportsBatch: false };
      },
    );

    if (outcome.duplicate) {
      return { duplicate: true, dispatched: 0 };
    }

    const batch = outcome.result ?? { rows: [], supportsBatch: false };
    createdNotifications.push(...batch.rows);

    if (batch.supportsBatch) {
      await this.attemptSendBatch(createdNotifications);
    } else {
      await Promise.all(
        createdNotifications.map((notification) =>
          this.attemptSend(notification),
        ),
      );
    }

    return {
      duplicate: false,
      dispatched: createdNotifications.length,
    };
  }

  @Cron(CronExpression.EVERY_10_SECONDS)
  async handleScheduledRetries(): Promise<void> {
    if (
      process.env.PAYLINK_WORKERS_ENABLED === 'false' ||
      this.isShuttingDown ||
      this.isRetrying
    ) {
      return;
    }
    this.isRetrying = true;
    try {
      await this.processDueRetries();
    } catch (error: unknown) {
      if (!this.isShuttingDown) {
        this.logger.warn(
          `Scheduled notification retry failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    } finally {
      this.isRetrying = false;
    }
  }

  async processDueRetries(now: Date = new Date()): Promise<number> {
    const due = await this.prisma.notification.findMany({
      where: {
        status: {
          in: [NotificationStatus.PENDING, NotificationStatus.RETRYING],
        },
        retryCount: { lt: MAX_NOTIFICATION_RETRIES },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    for (const item of due) {
      await this.attemptSend(item, now);
    }
    return due.length;
  }

  async attemptSend(
    notification: Notification,
    now: Date = new Date(),
  ): Promise<Notification> {
    if (
      notification.status === NotificationStatus.SENT ||
      notification.status === NotificationStatus.UNDELIVERED
    ) {
      return notification;
    }

    // Atomically lease the delivery attempt so concurrent retry workers cannot double-send
    const claimed = await this.prisma.notification.updateMany({
      where: {
        id: notification.id,
        status: {
          in: [NotificationStatus.PENDING, NotificationStatus.RETRYING],
        },
        retryCount: notification.retryCount,
      },
      data: {
        nextRetryAt: new Date(now.getTime() + 30_000),
      },
    });
    if (claimed.count === 0) {
      return notification;
    }

    const provider = this.getProvider(notification.channel);
    try {
      await provider.send({
        notificationId: notification.id,
        channel: notification.channel,
        recipient: notification.recipient,
        templateKey: notification.templateKey,
        body: notification.body,
      });

      return this.prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: NotificationStatus.SENT,
          sentAt: now,
          nextRetryAt: null,
          lastError: null,
        },
      });
    } catch (error: unknown) {
      return this.recordDeliveryFailure(notification, error, now);
    }
  }

  /**
   * Sends freshly created notifications owned exclusively by the idempotent consumer,
   * collapsing 3x lease+update round-trips into one batched updateMany on PostgreSQL.
   */
  private async attemptSendBatch(
    notifications: Notification[],
    now: Date = new Date(),
  ): Promise<void> {
    if (notifications.length === 0) {
      return;
    }

    const results = await Promise.allSettled(
      notifications.map((notification) =>
        this.getProvider(notification.channel).send({
          notificationId: notification.id,
          channel: notification.channel,
          recipient: notification.recipient,
          templateKey: notification.templateKey,
          body: notification.body,
        }),
      ),
    );

    const sentIds: bigint[] = [];
    const failed: Array<{ notification: Notification; reason: unknown }> = [];
    results.forEach((outcome, index) => {
      const notification = notifications[index];
      if (outcome.status === 'fulfilled') {
        sentIds.push(notification.id);
      } else {
        failed.push({ notification, reason: outcome.reason });
      }
    });

    if (sentIds.length > 0) {
      await this.prisma.notification.updateMany({
        where: { id: { in: sentIds } },
        data: {
          status: NotificationStatus.SENT,
          sentAt: now,
          nextRetryAt: null,
          lastError: null,
        },
      });
    }

    for (const item of failed) {
      await this.recordDeliveryFailure(item.notification, item.reason, now);
    }
  }

  private async recordDeliveryFailure(
    notification: Notification,
    error: unknown,
    now: Date,
  ): Promise<Notification> {
    const errMsg =
      error instanceof Error
        ? error.message
        : error &&
            typeof error === 'object' &&
            'message' in error &&
            typeof (error as { message: unknown }).message === 'string'
          ? (error as { message: string }).message
          : 'Notification delivery failed';
    const nextRetryCount = notification.retryCount + 1;
    const exhausted = nextRetryCount >= MAX_NOTIFICATION_RETRIES;
    const backoffMs =
      NOTIFICATION_RETRY_BACKOFF_MS[
        Math.min(nextRetryCount - 1, NOTIFICATION_RETRY_BACKOFF_MS.length - 1)
      ];

    const updated = await this.prisma.notification.update({
      where: { id: notification.id },
      data: {
        status: exhausted
          ? NotificationStatus.UNDELIVERED
          : NotificationStatus.RETRYING,
        retryCount: nextRetryCount,
        nextRetryAt: exhausted
          ? null
          : new Date(now.getTime() + backoffMs),
        lastError: errMsg.slice(0, 500),
      },
    });

    if (exhausted) {
      await this.auditService.record({
        actorUserId: notification.userId,
        action: 'NOTIFICATION_UNDELIVERED',
        entityType: 'NOTIFICATION',
        entityReference: notification.id.toString(),
        reason: `Exhausted ${MAX_NOTIFICATION_RETRIES} retries: ${errMsg}`,
        metadata: {
          channel: notification.channel,
          templateKey: notification.templateKey,
        },
      });
    } else {
      this.logger.warn(
        `Notification #${notification.id.toString()} (${notification.channel}) failed attempt ${nextRetryCount}: ${errMsg}`,
      );
    }

    return updated;
  }

  async manualRetry(notificationId: bigint, actorUserId: bigint) {
    const existing = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });
    if (!existing) {
      throw new NotFoundException('Notification not found');
    }
    if (existing.status === NotificationStatus.SENT) {
      throw new BadRequestException('Notification was already delivered');
    }

    const reset = await this.prisma.notification.update({
      where: { id: existing.id },
      data: {
        status: NotificationStatus.RETRYING,
        retryCount: 0,
        nextRetryAt: new Date(),
      },
    });

    await this.auditService.record({
      actorUserId,
      action: 'NOTIFICATION_MANUAL_RETRY',
      entityType: 'NOTIFICATION',
      entityReference: existing.id.toString(),
      reason: 'Support/Admin triggered manual notification retry',
    });

    const retried = await this.attemptSend(reset);
    return this.serialize(retried);
  }

  async listNotifications(
    actorUserId: bigint,
    actorRole: UserRole,
    query: ListNotificationsQueryDto,
  ) {
    const isStaff =
      actorRole === UserRole.SUPPORT || actorRole === UserRole.ADMIN;

    const filterUserId = isStaff
      ? query.userId
        ? BigInt(query.userId)
        : undefined
      : actorUserId;

    const rows = await this.prisma.notification.findMany({
      where: {
        userId: filterUserId,
        paymentId: query.paymentId ? BigInt(query.paymentId) : undefined,
        status: query.status,
        channel: query.channel,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return rows.map((row) => this.serialize(row));
  }

  private getProvider(channel: NotificationChannel): NotificationProviderPort {
    switch (channel) {
      case NotificationChannel.SMS:
        return this.smsProvider;
      case NotificationChannel.EMAIL:
        return this.emailProvider;
      case NotificationChannel.PUSH:
        return this.pushProvider;
    }
  }

  private resolveRecipient(
    channel: NotificationChannel,
    user: { email: string; phone: string | null; id: bigint },
  ): string | null {
    switch (channel) {
      case NotificationChannel.SMS:
        return user.phone ?? null;
      case NotificationChannel.EMAIL:
        return user.email;
      case NotificationChannel.PUSH:
        return `push:user:${user.id.toString()}`;
    }
  }

  private serialize(n: Notification) {
    return {
      id: n.id.toString(),
      eventId: n.eventId,
      paymentId: n.paymentId?.toString() ?? null,
      userId: n.userId.toString(),
      channel: n.channel,
      templateKey: n.templateKey,
      recipient: n.recipient,
      body: n.body,
      status: n.status,
      retryCount: n.retryCount,
      nextRetryAt: n.nextRetryAt,
      lastError: n.lastError,
      createdAt: n.createdAt,
      sentAt: n.sentAt,
    };
  }
}
