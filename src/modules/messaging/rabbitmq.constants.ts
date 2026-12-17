export const PAYLINK_EVENTS_EXCHANGE = 'paylink.events';
export const PAYLINK_DLX_EXCHANGE = 'paylink.events.dlx';

export const NOTIFICATIONS_QUEUE = 'paylink.notifications.queue';
export const NOTIFICATIONS_DLQ = 'paylink.notifications.dlq';
export const NOTIFICATIONS_DLQ_ROUTING_KEY = 'notifications.dlq';

export const RECONCILIATION_QUEUE = 'paylink.reconciliation.queue';
export const RECONCILIATION_DLQ = 'paylink.reconciliation.dlq';
export const RECONCILIATION_DLQ_ROUTING_KEY = 'reconciliation.dlq';

export const NOTIFICATION_ROUTING_KEYS = [
  'payment.completed',
  'payment.failed',
  'payment.unknown',
  'payment.refunded',
] as const;

export const RECONCILIATION_ROUTING_KEYS = ['settlement.uploaded'] as const;

export const MAX_OUTBOX_RETRIES = 10;
