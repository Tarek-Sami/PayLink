import { Module } from '@nestjs/common';
import { MessagingModule } from '../messaging/messaging.module';
import {
  EMAIL_PROVIDER,
  HttpEmailProvider,
  HttpPushProvider,
  HttpSmsProvider,
  PUSH_PROVIDER,
  SMS_PROVIDER,
} from './notification-providers';
import { NotificationTemplateService } from './notification-templates.service';
import { NotificationsConsumer } from './notifications.consumer';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [MessagingModule],
  controllers: [NotificationsController],
  providers: [
    NotificationTemplateService,
    NotificationsService,
    NotificationsConsumer,
    { provide: SMS_PROVIDER, useClass: HttpSmsProvider },
    { provide: EMAIL_PROVIDER, useClass: HttpEmailProvider },
    { provide: PUSH_PROVIDER, useClass: HttpPushProvider },
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
