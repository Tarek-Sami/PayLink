import { jest } from '@jest/globals';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  BillerProtocol,
  MatchStatus,
  PaymentStatus,
  Prisma,
  SettlementFileStatus,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { IdempotentConsumerService } from '../messaging/idempotent-consumer.service';
import { OutboxRelayService } from '../messaging/outbox-relay.service';
import { ReconciliationService } from './reconciliation.service';
import {
  parseCsvSettlement,
  parseJsonSettlement,
} from './settlement-parser.util';

describe('ReconciliationService & Settlement Parser (Hard Case 7)', () => {
  it('parses CSV and JSON settlement payloads accurately using exact Decimal money', () => {
    const csv = [
      'external_reference,payment_reference,amount,status,settled_at',
      'ELC2-TX-1,PAY-100,125.50,SETTLED,2026-12-15T10:00:00Z',
      'ELC2-TX-2,PAY-101,85.00,FAILED,2026-12-15T10:05:00Z',
    ].join('\n');

    const csvRows = parseCsvSettlement(csv);
    expect(csvRows).toHaveLength(2);
    expect(csvRows[0].amount.toString()).toBe('125.50');
    expect(csvRows[1].paymentStatus).toBe('FAILED');

    const jsonRows = parseJsonSettlement([
      {
        externalReference: 'AQUA-1',
        paymentReference: 'PAY-200',
        amount: '99.95',
        status: 'SUCCESS',
      },
    ]);
    expect(jsonRows).toHaveLength(1);
    expect(jsonRows[0].amount.toString()).toBe('99.95');
  });

  it('Hard Case 7: detects STATUS_MISMATCH (biller SETTLED vs PayLink FAILED), AMOUNT_MISMATCH, MISSING_IN_PAYLINK, and MISSING_IN_BILLER without altering wallets or payment status', async () => {
    const createdRecords: Array<Record<string, unknown>> = [];
    let createdReport: Record<string, unknown> | null = null;
    const consumed = new Set<string>();
    const paymentUpdate = jest.fn();
    const walletUpdate = jest.fn();
    const auditRecord = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const csv = [
      'external_reference,payment_reference,amount,status,settled_at',
      'EXT-OK,PAY-OK,100.00,SETTLED,2026-12-15T10:00:00Z',
      'EXT-FAIL-SETTLED,PAY-FAIL,85.00,SETTLED,2026-12-15T10:02:00Z',
      'EXT-AMT,PAY-AMT,55.00,SETTLED,2026-12-15T10:03:00Z',
      'EXT-ORPHAN,,30.00,SETTLED,2026-12-15T10:04:00Z',
    ].join('\n');

    const prismaMock = {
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
      settlementFile: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          id: 9n,
          billerId: 2n,
          fileName: 'aquaco.csv',
          fileFormat: 'CSV',
          rawContent: csv,
          fileStatus: SettlementFileStatus.UPLOADED,
        }),
        update: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      },
      payment: {
        findFirst: jest
          .fn<(args: { where: { referenceNo?: string } }) => Promise<unknown>>()
          .mockImplementation(async ({ where }) => {
            if (where.referenceNo === 'PAY-OK') {
              return {
                id: 1n,
                referenceNo: 'PAY-OK',
                billerReference: 'EXT-OK',
                amount: new Prisma.Decimal('100.00'),
                status: PaymentStatus.COMPLETED,
              };
            }
            if (where.referenceNo === 'PAY-FAIL') {
              return {
                id: 2n,
                referenceNo: 'PAY-FAIL',
                billerReference: 'EXT-FAIL-SETTLED',
                amount: new Prisma.Decimal('85.00'),
                status: PaymentStatus.FAILED,
              };
            }
            if (where.referenceNo === 'PAY-AMT') {
              return {
                id: 3n,
                referenceNo: 'PAY-AMT',
                billerReference: 'EXT-AMT',
                amount: new Prisma.Decimal('50.00'),
                status: PaymentStatus.COMPLETED,
              };
            }
            return null;
          }),
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
          {
            id: 1n,
            referenceNo: 'PAY-OK',
            billerReference: 'EXT-OK',
            amount: new Prisma.Decimal('100.00'),
            status: PaymentStatus.COMPLETED,
          },
          {
            id: 4n,
            referenceNo: 'PAY-MISSING-FROM-FILE',
            billerReference: null,
            amount: new Prisma.Decimal('40.00'),
            status: PaymentStatus.COMPLETED,
          },
        ]),
        update: paymentUpdate,
      },
      wallet: { update: walletUpdate },
      settlementRecord: {
        create: jest
          .fn<(args: { data: Record<string, unknown> }) => Promise<unknown>>()
          .mockImplementation(async ({ data }) => {
            createdRecords.push(data);
            return { id: BigInt(createdRecords.length), ...data };
          }),
      },
      reconciliationReport: {
        create: jest
          .fn<(args: { data: Record<string, unknown> }) => Promise<unknown>>()
          .mockImplementation(async ({ data }) => {
            createdReport = { id: 77n, ...data };
            return createdReport;
          }),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn(prismaMock),
      ),
    } as unknown as PrismaService;

    const service = new ReconciliationService(
      prismaMock,
      new IdempotentConsumerService(prismaMock),
      {} as OutboxRelayService,
      { record: auditRecord } as unknown as AuditService,
    );

    const event = {
      eventId: 'evt-recon-1',
      eventType: 'settlement.uploaded',
      aggregateId: '9',
      occurredAt: '2026-12-15T12:00:00Z',
      payload: {
        settlementId: '9',
        reportDate: '2026-12-15',
        actorUserId: '1',
      },
    };

    const res = await service.processSettlementEvent(event);
    expect(res).toEqual({ duplicate: false, reportId: '77' });

    const statuses = createdRecords.map((r) => r.matchStatus);
    expect(statuses).toEqual([
      MatchStatus.MATCHED,
      MatchStatus.STATUS_MISMATCH, // PAY-FAIL settled in biller file!
      MatchStatus.AMOUNT_MISMATCH, // 55.00 vs 50.00
      MatchStatus.MISSING_IN_PAYLINK, // EXT-ORPHAN (30.00)
      MatchStatus.MISSING_IN_BILLER, // PAY-MISSING-FROM-FILE (40.00)
    ]);

    expect(createdReport?.matchedCount).toBe(1);
    expect(createdReport?.unmatchedCount).toBe(4);
    // Difference = 85.00 (STATUS_MISMATCH) + 5.00 (AMOUNT_MISMATCH) + 30.00 (MISSING_IN_PAYLINK) + 40.00 (MISSING_IN_BILLER) = 160.00
    expect(String(createdReport?.totalDifference)).toBe('160');
    expect(createdReport?.reportStatus).toBe('DISCREPANCY_FOUND');

    // Critical financial invariant: NEVER automatically alter payments or wallets
    expect(paymentUpdate).not.toHaveBeenCalled();
    expect(walletUpdate).not.toHaveBeenCalled();

    // Duplicate event replay must be ignored
    const replay = await service.processSettlementEvent(event);
    expect(replay).toEqual({ duplicate: true });
    expect(createdRecords).toHaveLength(5);
  });

  it('rejects duplicate file uploads, validates invalid CSV/JSON payloads, flags duplicate rows in file, and prevents reprocessing processed files', async () => {
    // 1. Invalid CSV / JSON payloads -> BadRequestException
    expect(() => parseCsvSettlement('only_header')).toThrow(BadRequestException);
    expect(() =>
      parseCsvSettlement('external_reference,amount,status\nE1,-5.00,SETTLED'),
    ).toThrow(BadRequestException);
    expect(() =>
      parseCsvSettlement('external_reference,amount,status\nE1,abc,SETTLED'),
    ).toThrow(BadRequestException);
    expect(() => parseJsonSettlement([])).toThrow(BadRequestException);
    expect(() =>
      parseJsonSettlement([{ externalReference: 'E1', amount: '10', status: '' }]),
    ).toThrow(BadRequestException);

    // 2. Duplicate settlement file upload -> ConflictException
    const dupUploadService = new ReconciliationService(
      {
        biller: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 2n,
            code: 'AQUACO',
            protocol: BillerProtocol.SOAP_XML,
          }),
        },
        settlementFile: {
          findFirst: jest
            .fn<() => Promise<unknown>>()
            .mockResolvedValue({ id: 99n, fileName: 'dup.csv' }),
        },
      } as unknown as PrismaService,
      {} as IdempotentConsumerService,
      {} as OutboxRelayService,
      {} as AuditService,
    );

    await expect(
      dupUploadService.ingestSettlement(1n, {
        billerCode: 'AQUACO',
        fileName: 'dup.csv',
        format: 'CSV',
        csvContent:
          'external_reference,amount,status\nEXT-1,50.00,SETTLED',
      }),
    ).rejects.toThrow(ConflictException);

    // 3. Reprocessing already PROCESSED file under a DIFFERENT eventId -> no new report/records
    const recordCreateSpy = jest.fn();
    const reportCreateSpy = jest.fn();
    const reprocessService = new ReconciliationService(
      {
        consumedEvent: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
          create: jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 1n }),
        },
        settlementFile: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 50n,
            billerId: 2n,
            fileStatus: SettlementFileStatus.PROCESSED,
            rawContent: 'external_reference,amount,status\nEXT-1,50.00,SETTLED',
          }),
        },
        reconciliationReport: {
          findFirst: jest
            .fn<() => Promise<unknown>>()
            .mockResolvedValue({ id: 88n }),
          create: reportCreateSpy,
        },
        settlementRecord: { create: recordCreateSpy },
        runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
          fn({
            consumedEvent: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
              create: jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 1n }),
            },
            settlementFile: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 50n,
                billerId: 2n,
                fileStatus: SettlementFileStatus.PROCESSED,
                rawContent: 'external_reference,amount,status\nEXT-1,50.00,SETTLED',
              }),
            },
            reconciliationReport: {
              findFirst: jest
                .fn<() => Promise<unknown>>()
                .mockResolvedValue({ id: 88n }),
              create: reportCreateSpy,
            },
            settlementRecord: { create: recordCreateSpy },
          }),
        ),
      } as unknown as PrismaService,
      new IdempotentConsumerService({
        runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
          fn({
            consumedEvent: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
              create: jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 1n }),
            },
            settlementFile: {
              findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
                id: 50n,
                billerId: 2n,
                fileStatus: SettlementFileStatus.PROCESSED,
                rawContent: 'external_reference,amount,status\nEXT-1,50.00,SETTLED',
              }),
            },
            reconciliationReport: {
              findFirst: jest
                .fn<() => Promise<unknown>>()
                .mockResolvedValue({ id: 88n }),
              create: reportCreateSpy,
            },
            settlementRecord: { create: recordCreateSpy },
          }),
        ),
      } as unknown as PrismaService),
      {} as OutboxRelayService,
      {} as AuditService,
    );

    const reprocessed = await reprocessService.processSettlementEvent({
      eventId: 'evt-brand-new-replay',
      eventType: 'settlement.uploaded',
      aggregateId: '50',
      occurredAt: new Date().toISOString(),
      payload: { settlementId: '50', reportDate: '2026-12-15' },
    });
    expect(reprocessed).toEqual({ duplicate: false, reportId: '88' });
    expect(reportCreateSpy).not.toHaveBeenCalled();
    expect(recordCreateSpy).not.toHaveBeenCalled();

    // 4. Duplicate settlement record inside the SAME CSV file -> flagged as discrepancy, NOT double matched
    const dupRowRecords: Array<Record<string, unknown>> = [];
    const dupRowPrisma = {
      consumedEvent: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
        create: jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 1n }),
      },
      settlementFile: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          id: 51n,
          billerId: 2n,
          fileFormat: 'CSV',
          fileStatus: SettlementFileStatus.UPLOADED,
          rawContent: [
            'external_reference,payment_reference,amount,status,settled_at',
            'EXT-SAME,PAY-100,100.00,SETTLED,2026-12-15T10:00:00Z',
            'EXT-SAME,PAY-100,100.00,SETTLED,2026-12-15T10:00:00Z',
          ].join('\n'),
        }),
        update: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      },
      payment: {
        findFirst: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          id: 1n,
          referenceNo: 'PAY-100',
          billerReference: 'EXT-SAME',
          amount: new Prisma.Decimal('100.00'),
          status: PaymentStatus.COMPLETED,
        }),
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      },
      settlementRecord: {
        create: jest
          .fn<(args: { data: Record<string, unknown> }) => Promise<unknown>>()
          .mockImplementation(async ({ data }) => {
            dupRowRecords.push(data);
            return { id: BigInt(dupRowRecords.length) };
          }),
      },
      reconciliationReport: {
        create: jest
          .fn<(args: { data: Record<string, unknown> }) => Promise<unknown>>()
          .mockImplementation(async ({ data }) => ({ id: 89n, ...data })),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn(dupRowPrisma),
      ),
    } as unknown as PrismaService;

    const dupRowService = new ReconciliationService(
      dupRowPrisma,
      new IdempotentConsumerService(dupRowPrisma),
      {} as OutboxRelayService,
      { record: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) } as unknown as AuditService,
    );
    await dupRowService.processSettlementEvent({
      eventId: 'evt-dup-row',
      eventType: 'settlement.uploaded',
      aggregateId: '51',
      occurredAt: new Date().toISOString(),
      payload: { settlementId: '51', reportDate: '2026-12-15' },
    });
    expect(dupRowRecords).toHaveLength(2);
    expect(dupRowRecords[0].matchStatus).toBe(MatchStatus.MATCHED);
    expect(dupRowRecords[1].matchStatus).toBe(MatchStatus.STATUS_MISMATCH);
    expect(String(dupRowRecords[1].discrepancyNote)).toContain(
      'Duplicate settlement entry',
    );
  });

  it('supports listReports, getReportById (with 404 guard), listDiscrepancies, and unknown biller / invalid date errors', async () => {
    const prismaQueryMock = {
      biller: {
        findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
      },
      reconciliationReport: {
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
          {
            id: 1n,
            settlementId: 2n,
            reportDate: new Date('2026-12-15T00:00:00Z'),
            matchedCount: 5,
            unmatchedCount: 1,
            totalDifference: new Prisma.Decimal('20.00'),
            reportStatus: 'DISCREPANCY_FOUND',
            createdAt: new Date(),
            settlement: { biller: { code: 'AQUACO' }, fileName: 'a.csv' },
          },
        ]),
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: 1n,
            settlementId: 2n,
            reportDate: new Date('2026-12-15T00:00:00Z'),
            matchedCount: 5,
            unmatchedCount: 1,
            totalDifference: new Prisma.Decimal('20.00'),
            reportStatus: 'DISCREPANCY_FOUND',
            createdAt: new Date(),
            settlement: {
              biller: { code: 'AQUACO' },
              fileName: 'a.csv',
              records: [
                {
                  id: 10n,
                  settlementId: 2n,
                  paymentId: null,
                  externalReference: 'EXT-9',
                  paymentReference: null,
                  amount: new Prisma.Decimal('20.00'),
                  paymentStatus: 'SETTLED',
                  matchStatus: MatchStatus.MISSING_IN_PAYLINK,
                  discrepancyNote: 'Missing',
                },
              ],
            },
          }),
      },
      settlementRecord: {
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
          {
            id: 10n,
            settlementId: 2n,
            paymentId: 3n,
            externalReference: 'EXT-9',
            paymentReference: 'PAY-3',
            amount: new Prisma.Decimal('20.00'),
            paymentStatus: 'SETTLED',
            matchStatus: MatchStatus.STATUS_MISMATCH,
            discrepancyNote: 'PayLink FAILED',
            settlement: { biller: { code: 'AQUACO' }, fileName: 'a.csv' },
            payment: { status: PaymentStatus.FAILED },
          },
        ]),
      },
    } as unknown as PrismaService;

    const service = new ReconciliationService(
      prismaQueryMock,
      {} as IdempotentConsumerService,
      {} as OutboxRelayService,
      {} as AuditService,
    );

    await expect(
      service.ingestSettlement(1n, {
        billerCode: 'UNKNOWN',
        fileName: 'f.csv',
        format: 'CSV',
        csvContent: 'external_reference,amount,status\nE1,10,SETTLED',
      }),
    ).rejects.toThrow(NotFoundException);

    const reports = await service.listReports({ billerCode: 'AQUACO' });
    expect(reports).toHaveLength(1);
    expect(reports[0].billerCode).toBe('AQUACO');

    await expect(service.getReportById(999n)).rejects.toThrow(
      NotFoundException,
    );
    const detail = await service.getReportById(1n);
    expect(detail.records).toHaveLength(1);

    const discrepancies = await service.listDiscrepancies();
    expect(discrepancies).toHaveLength(1);
    expect(discrepancies[0].paylinkStatus).toBe(PaymentStatus.FAILED);
  });
});
