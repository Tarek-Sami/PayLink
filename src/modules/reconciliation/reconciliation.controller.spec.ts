import { jest } from '@jest/globals';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { UserRole } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import {
  MessageBrokerPort,
  QueueMessageHandler,
} from '../messaging/messaging.types';
import { RECONCILIATION_QUEUE } from '../messaging/rabbitmq.constants';
import { IngestSettlementDto } from './dto/reconciliation.dto';
import { ReconciliationConsumer } from './reconciliation.consumer';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

describe('ReconciliationController & ReconciliationConsumer', () => {
  it('delegates settlement upload, reports list, report detail, and discrepancies list', async () => {
    const ingestMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ settlementId: '1' });
    const listReportsMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);
    const getReportMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: '1' });
    const listDiscrepanciesMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);

    const controller = new ReconciliationController({
      ingestSettlement: ingestMock,
      listReports: listReportsMock,
      getReportById: getReportMock,
      listDiscrepancies: listDiscrepanciesMock,
    } as unknown as ReconciliationService);

    const support: AuthenticatedUser = {
      userId: '7',
      email: 'support@paylink.test',
      role: UserRole.SUPPORT,
    };

    const dto: IngestSettlementDto = {
      billerCode: 'AQUACO',
      fileName: 'aqua.csv',
      format: 'CSV',
      csvContent: 'external_reference,amount,status\nE1,10.00,SETTLED',
    };
    await controller.ingestSettlement(support, dto);
    expect(ingestMock).toHaveBeenCalledWith(7n, dto);

    await controller.listReports({
      billerCode: 'AQUACO',
      reportStatus: 'DISCREPANCY_FOUND',
    });
    expect(listReportsMock).toHaveBeenCalledWith({
      billerCode: 'AQUACO',
      reportStatus: 'DISCREPANCY_FOUND',
    });

    await controller.getReport(12);
    expect(getReportMock).toHaveBeenCalledWith(12n);

    await controller.listDiscrepancies();
    expect(listDiscrepanciesMock).toHaveBeenCalledTimes(1);
  });

  it('ReconciliationConsumer returns ACK on valid batch and DEAD_LETTER on invalid batch', async () => {
    let handlerRef: QueueMessageHandler | null = null;
    const subscribeMock = jest
      .fn<MessageBrokerPort['subscribe']>()
      .mockImplementation(async (_q, handler) => {
        handlerRef = handler;
      });
    const processMock = jest
      .fn<ReconciliationService['processSettlementEvent']>()
      .mockResolvedValueOnce({ duplicate: false, reportId: '5' })
      .mockRejectedValueOnce(new BadRequestException('Invalid settlementId'));

    const consumer = new ReconciliationConsumer(
      {
        publish: jest.fn<MessageBrokerPort['publish']>(),
        subscribe: subscribeMock,
        isConnected: () => true,
      },
      {
        processSettlementEvent: processMock,
      } as unknown as ReconciliationService,
    );

    await consumer.onModuleInit();
    expect(subscribeMock).toHaveBeenCalledWith(
      RECONCILIATION_QUEUE,
      expect.any(Function),
    );

    expect(
      await handlerRef!({
        eventId: 's-1',
        eventType: 'settlement.uploaded',
        aggregateId: '5',
        occurredAt: new Date().toISOString(),
        payload: { settlementId: '5' },
      }),
    ).toBe('ACK');

    expect(
      await handlerRef!({
        eventId: 's-bad',
        eventType: 'settlement.uploaded',
        aggregateId: '0',
        occurredAt: new Date().toISOString(),
        payload: {},
      }),
    ).toBe('DEAD_LETTER');

    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    await expect(
      pipe.transform(
        { billerCode: 'A', fileName: '', format: 'XML' },
        { type: 'body', metatype: IngestSettlementDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
