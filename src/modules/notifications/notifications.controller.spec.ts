import { jest } from '@jest/globals';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import {
  NotificationChannel,
  NotificationStatus,
  UserRole,
} from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import {
  MessageBrokerPort,
  QueueMessageHandler,
} from '../messaging/messaging.types';
import { NOTIFICATIONS_QUEUE } from '../messaging/rabbitmq.constants';
import { ListNotificationsQueryDto } from './dto/notifications.dto';
import { NotificationsConsumer } from './notifications.consumer';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

describe('NotificationsController & NotificationsConsumer', () => {
  it('delegates listNotifications and manualRetry to NotificationsService', async () => {
    const listMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const retryMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: NotificationStatus.SENT });

    const controller = new NotificationsController({
      listNotifications: listMock,
      manualRetry: retryMock,
    } as unknown as NotificationsService);

    const customer: AuthenticatedUser = {
      userId: '5',
      email: 'c@paylink.test',
      role: UserRole.CUSTOMER,
    };
    const support: AuthenticatedUser = {
      userId: '2',
      email: 's@paylink.test',
      role: UserRole.SUPPORT,
    };

    await controller.listNotifications(customer, {
      status: NotificationStatus.SENT,
      channel: NotificationChannel.SMS,
    });
    expect(listMock).toHaveBeenCalledWith(5n, UserRole.CUSTOMER, {
      status: NotificationStatus.SENT,
      channel: NotificationChannel.SMS,
    });

    await controller.retryNotification(support, 42);
    expect(retryMock).toHaveBeenCalledWith(42n, 2n);
  });

  it('NotificationsConsumer returns ACK on handled events and DEAD_LETTER on invalid payloads', async () => {
    let registeredHandler: QueueMessageHandler | null = null;
    const subscribeMock = jest
      .fn<MessageBrokerPort['subscribe']>()
      .mockImplementation(async (_q, handler) => {
        registeredHandler = handler;
      });
    const handleEventMock = jest
      .fn<NotificationsService['handlePaymentEvent']>()
      .mockResolvedValueOnce({ duplicate: false, dispatched: 3 })
      .mockRejectedValueOnce(new BadRequestException('Missing userId'));

    const consumer = new NotificationsConsumer(
      {
        publish: jest.fn<MessageBrokerPort['publish']>(),
        subscribe: subscribeMock,
        isConnected: () => true,
      },
      {
        handlePaymentEvent: handleEventMock,
      } as unknown as NotificationsService,
    );

    await consumer.onModuleInit();
    expect(subscribeMock).toHaveBeenCalledWith(
      NOTIFICATIONS_QUEUE,
      expect.any(Function),
    );

    const ackResult = await registeredHandler!({
      eventId: 'evt-1',
      eventType: 'payment.completed',
      aggregateId: '1',
      occurredAt: new Date().toISOString(),
      payload: { userId: '5' },
    });
    expect(ackResult).toBe('ACK');

    const dlqResult = await registeredHandler!({
      eventId: 'evt-bad',
      eventType: 'payment.completed',
      aggregateId: '1',
      occurredAt: new Date().toISOString(),
      payload: {},
    });
    expect(dlqResult).toBe('DEAD_LETTER');

    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    await expect(
      pipe.transform(
        { status: 'UNKNOWN_STATUS' },
        { type: 'query', metatype: ListNotificationsQueryDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
