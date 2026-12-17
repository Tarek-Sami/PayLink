import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationChannel } from '../../../generated/prisma';

export interface NotificationSendPayload {
  notificationId: bigint;
  channel: NotificationChannel;
  recipient: string;
  templateKey: string;
  body: string;
}

export interface NotificationProviderPort {
  send(payload: NotificationSendPayload): Promise<void>;
}

export const SMS_PROVIDER = Symbol('SMS_PROVIDER');
export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');
export const PUSH_PROVIDER = Symbol('PUSH_PROVIDER');

async function postWebhookOrSimulate(
  logger: Logger,
  channel: NotificationChannel,
  webhookUrl: string | undefined,
  forceFail: boolean,
  timeoutMs: number,
  payload: NotificationSendPayload,
): Promise<void> {
  if (forceFail) {
    throw new Error(`${channel} provider unavailable (outage simulation)`);
  }
  if (!webhookUrl) {
    logger.debug(
      `[Simulated ${channel}] to=${payload.recipient} template=${payload.templateKey}`,
    );
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel,
        recipient: payload.recipient,
        templateKey: payload.templateKey,
        body: payload.body,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`${channel} gateway responded HTTP ${res.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function resolveTimeoutMs(config: ConfigService): number {
  const parsed = Number(config.get<string>('NOTIFICATION_TIMEOUT_MS'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
}

@Injectable()
export class HttpSmsProvider implements NotificationProviderPort {
  private readonly logger = new Logger(HttpSmsProvider.name);

  constructor(private readonly config: ConfigService) {}

  async send(payload: NotificationSendPayload): Promise<void> {
    await postWebhookOrSimulate(
      this.logger,
      NotificationChannel.SMS,
      this.config.get<string>('NOTIFICATION_SMS_WEBHOOK_URL'),
      this.config.get<string>('NOTIFICATION_SMS_FAIL') === 'true',
      resolveTimeoutMs(this.config),
      payload,
    );
  }
}

@Injectable()
export class HttpEmailProvider implements NotificationProviderPort {
  private readonly logger = new Logger(HttpEmailProvider.name);

  constructor(private readonly config: ConfigService) {}

  async send(payload: NotificationSendPayload): Promise<void> {
    await postWebhookOrSimulate(
      this.logger,
      NotificationChannel.EMAIL,
      this.config.get<string>('NOTIFICATION_EMAIL_WEBHOOK_URL'),
      this.config.get<string>('NOTIFICATION_EMAIL_FAIL') === 'true',
      resolveTimeoutMs(this.config),
      payload,
    );
  }
}

@Injectable()
export class HttpPushProvider implements NotificationProviderPort {
  private readonly logger = new Logger(HttpPushProvider.name);

  constructor(private readonly config: ConfigService) {}

  async send(payload: NotificationSendPayload): Promise<void> {
    await postWebhookOrSimulate(
      this.logger,
      NotificationChannel.PUSH,
      this.config.get<string>('NOTIFICATION_PUSH_WEBHOOK_URL'),
      this.config.get<string>('NOTIFICATION_PUSH_FAIL') === 'true',
      resolveTimeoutMs(this.config),
      payload,
    );
  }
}
