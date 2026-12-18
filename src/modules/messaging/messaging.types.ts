export interface PayLinkDomainEvent<
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  occurredAt: string;
  payload: TPayload;
}

export type ConsumerAckAction = 'ACK' | 'RETRY_REQUEUE' | 'DEAD_LETTER';

export type QueueMessageHandler = (
  event: PayLinkDomainEvent,
) => Promise<ConsumerAckAction>;

export const MESSAGE_BROKER = Symbol('MESSAGE_BROKER');

export interface MessageBrokerPort {
  publish(routingKey: string, event: PayLinkDomainEvent): Promise<void>;
  publishBatch?(
    items: ReadonlyArray<{ routingKey: string; event: PayLinkDomainEvent }>,
  ): Promise<void>;
  subscribe(queue: string, handler: QueueMessageHandler): Promise<void>;
  isConnected(): boolean;
}
