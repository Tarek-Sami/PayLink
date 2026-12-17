import { Injectable } from '@nestjs/common';
import { NotificationChannel } from '../../../generated/prisma';

export interface RenderedNotificationMessage {
  channel: NotificationChannel;
  templateKey: string;
  body: string;
}

@Injectable()
export class NotificationTemplateService {
  renderForEvent(
    eventType: string,
    payload: Record<string, unknown>,
  ): RenderedNotificationMessage[] {
    const referenceNo =
      typeof payload.referenceNo === 'string' ? payload.referenceNo : 'N/A';
    const amount = typeof payload.amount === 'string' ? payload.amount : '0.00';
    const total = typeof payload.total === 'string' ? payload.total : amount;
    const failureReason =
      typeof payload.failureReason === 'string' && payload.failureReason.trim()
        ? payload.failureReason.trim()
        : 'Provider declined transaction';

    switch (eventType) {
      case 'payment.completed':
        return [
          {
            channel: NotificationChannel.SMS,
            templateKey: 'PAYMENT_COMPLETED_SMS',
            body: `PayLink: Payment ${referenceNo} for ${total} EGP succeeded.`,
          },
          {
            channel: NotificationChannel.EMAIL,
            templateKey: 'PAYMENT_COMPLETED_EMAIL',
            body: `Receipt for Payment ${referenceNo}: Paid ${amount} EGP (+ fees = ${total} EGP). Status: COMPLETED.`,
          },
          {
            channel: NotificationChannel.PUSH,
            templateKey: 'PAYMENT_COMPLETED_PUSH',
            body: `Payment ${referenceNo} (${total} EGP) completed.`,
          },
        ];

      case 'payment.failed':
        return [
          {
            channel: NotificationChannel.SMS,
            templateKey: 'PAYMENT_FAILED_SMS',
            body: `PayLink: Payment ${referenceNo} failed (${failureReason}). Held funds of ${total} EGP have been released to your wallet.`,
          },
          {
            channel: NotificationChannel.EMAIL,
            templateKey: 'PAYMENT_FAILED_EMAIL',
            body: `Payment ${referenceNo} failed. Reason: ${failureReason}. Any held wallet amount (${total} EGP) has been released.`,
          },
          {
            channel: NotificationChannel.PUSH,
            templateKey: 'PAYMENT_FAILED_PUSH',
            body: `Payment ${referenceNo} failed: ${failureReason}. Funds released.`,
          },
        ];

      case 'payment.unknown':
        return [
          {
            channel: NotificationChannel.SMS,
            templateKey: 'PAYMENT_UNKNOWN_SMS',
            body: `PayLink: Payment ${referenceNo} is still processing due to biller delay. ${total} EGP remains safely held while we verify.`,
          },
          {
            channel: NotificationChannel.EMAIL,
            templateKey: 'PAYMENT_UNKNOWN_EMAIL',
            body: `Payment ${referenceNo} (${total} EGP) timed out awaiting biller confirmation. Processing is ongoing and we will notify you once confirmed.`,
          },
          {
            channel: NotificationChannel.PUSH,
            templateKey: 'PAYMENT_UNKNOWN_PUSH',
            body: `Payment ${referenceNo} is still processing.`,
          },
        ];

      case 'payment.refunded':
        return [
          {
            channel: NotificationChannel.SMS,
            templateKey: 'PAYMENT_REFUNDED_SMS',
            body: `PayLink: Refund of ${amount} EGP for payment ${referenceNo} has been credited to your wallet.`,
          },
          {
            channel: NotificationChannel.EMAIL,
            templateKey: 'PAYMENT_REFUNDED_EMAIL',
            body: `Your refund request for payment ${referenceNo} (${amount} EGP) was approved and credited to your available balance.`,
          },
          {
            channel: NotificationChannel.PUSH,
            templateKey: 'PAYMENT_REFUNDED_PUSH',
            body: `Refund of ${amount} EGP credited for ${referenceNo}.`,
          },
        ];

      default:
        return [];
    }
  }
}
