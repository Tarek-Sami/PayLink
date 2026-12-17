import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MatchStatus,
  Payment,
  PaymentStatus,
  Prisma,
  ReconciliationReport,
  SettlementFileStatus,
  SettlementRecord,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { IdempotentConsumerService } from '../messaging/idempotent-consumer.service';
import { PayLinkDomainEvent } from '../messaging/messaging.types';
import { OutboxRelayService } from '../messaging/outbox-relay.service';
import { IngestSettlementDto, ListReportsQueryDto } from './dto/reconciliation.dto';
import {
  isSettlementSettledStatus,
  parseCsvSettlement,
  ParsedSettlementItem,
  parseJsonSettlement,
} from './settlement-parser.util';

export const RECONCILIATION_CONSUMER_NAME = 'reconciliation-worker';

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotentConsumer: IdempotentConsumerService,
    private readonly outboxRelay: OutboxRelayService,
    private readonly auditService: AuditService,
  ) {}

  async ingestSettlement(actorUserId: bigint, dto: IngestSettlementDto) {
    const biller = await this.prisma.biller.findUnique({
      where: { code: dto.billerCode.trim().toUpperCase() },
    });
    if (!biller) {
      throw new NotFoundException(`Unknown biller code: ${dto.billerCode}`);
    }

    const cleanFileName = dto.fileName.trim();
    const existingUpload = await this.prisma.settlementFile.findFirst({
      where: { billerId: biller.id, fileName: cleanFileName },
    });
    if (existingUpload) {
      throw new ConflictException(
        `Settlement file "${cleanFileName}" has already been uploaded for ${biller.code}`,
      );
    }

    let rawContent: string;
    if (dto.format === 'CSV') {
      if (!dto.csvContent?.trim()) {
        throw new BadRequestException(
          'csvContent is required when format is CSV',
        );
      }
      parseCsvSettlement(dto.csvContent);
      rawContent = dto.csvContent;
    } else {
      if (!dto.records || dto.records.length === 0) {
        throw new BadRequestException(
          'records array is required when format is JSON',
        );
      }
      parseJsonSettlement(dto.records);
      rawContent = JSON.stringify(dto.records);
    }

    const reportDate = dto.settlementDate
      ? this.parseUtcDateOnly(dto.settlementDate)
      : this.parseUtcDateOnly(new Date().toISOString().slice(0, 10));

    const { file, eventId } = await this.prisma.runInTransaction(async (tx) => {
      const createdFile = await tx.settlementFile.create({
        data: {
          billerId: biller.id,
          fileName: dto.fileName.trim(),
          fileFormat: dto.format,
          rawContent,
          fileStatus: SettlementFileStatus.UPLOADED,
        },
      });

      const evtId = randomUUID();
      await tx.outboxEvent.create({
        data: {
          eventId: evtId,
          eventType: 'settlement.uploaded',
          aggregateId: createdFile.id.toString(),
          payload: {
            settlementId: createdFile.id.toString(),
            billerId: biller.id.toString(),
            billerCode: biller.code,
            fileName: createdFile.fileName,
            fileFormat: dto.format,
            reportDate: reportDate.toISOString().slice(0, 10),
            actorUserId: actorUserId.toString(),
          },
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'SETTLEMENT_FILE_UPLOADED',
          entityType: 'SETTLEMENT_FILE',
          entityReference: createdFile.id.toString(),
          reason: `Uploaded ${dto.format} settlement file ${createdFile.fileName} for ${biller.code}`,
        },
        tx,
      );

      return { file: createdFile, eventId: evtId };
    });

    if (!dto.deferProcessing) {
      await this.outboxRelay.flushPendingEvents();
    }

    const updatedFile = await this.prisma.settlementFile.findUnique({
      where: { id: file.id },
      include: { reports: true, records: true },
    });

    return {
      settlementId: file.id.toString(),
      outboxEventId: eventId,
      fileName: file.fileName,
      fileStatus: updatedFile?.fileStatus ?? file.fileStatus,
      reports: (updatedFile?.reports ?? []).map((r) => this.serializeReport(r)),
      discrepancies: (updatedFile?.records ?? [])
        .filter((rec) => rec.matchStatus !== MatchStatus.MATCHED)
        .map((rec) => this.serializeRecord(rec)),
    };
  }

  async processSettlementEvent(event: PayLinkDomainEvent): Promise<{
    duplicate: boolean;
    reportId?: string;
  }> {
    const rawSettlementId = event.payload.settlementId;
    if (typeof rawSettlementId !== 'string' || !/^\d+$/.test(rawSettlementId)) {
      throw new BadRequestException(
        `Settlement event ${event.eventId} missing valid settlementId`,
      );
    }
    const settlementId = BigInt(rawSettlementId);
    const reportDateStr =
      typeof event.payload.reportDate === 'string'
        ? event.payload.reportDate
        : new Date().toISOString().slice(0, 10);
    const reportDate = this.parseUtcDateOnly(reportDateStr);

    const rawActor = event.payload.actorUserId;
    const actorUserId =
      typeof rawActor === 'string' && /^\d+$/.test(rawActor)
        ? BigInt(rawActor)
        : null;

    const outcome = await this.idempotentConsumer.runIdempotently(
      RECONCILIATION_CONSUMER_NAME,
      event,
      async (tx) => {
        const file = await tx.settlementFile.findUnique({
          where: { id: settlementId },
        });
        if (!file) {
          throw new NotFoundException(
            `Settlement file ${settlementId.toString()} not found`,
          );
        }
        if (file.fileStatus === SettlementFileStatus.PROCESSED) {
          const existingReport = await tx.reconciliationReport.findFirst({
            where: { settlementId: file.id },
            orderBy: { id: 'asc' },
          });
          return existingReport;
        }
        if (!file.rawContent) {
          await tx.settlementFile.update({
            where: { id: file.id },
            data: { fileStatus: SettlementFileStatus.FAILED },
          });
          throw new BadRequestException('Settlement file has no raw content');
        }

        const items: ParsedSettlementItem[] =
          file.fileFormat === 'JSON'
            ? parseJsonSettlement(file.rawContent)
            : parseCsvSettlement(file.rawContent);

        return this.reconcileWithinTx(
          tx,
          file.id,
          file.billerId,
          items,
          reportDate,
          actorUserId,
        );
      },
    );

    if (outcome.duplicate) {
      return { duplicate: true };
    }
    return {
      duplicate: false,
      reportId: outcome.result?.id.toString(),
    };
  }

  async listReports(query: ListReportsQueryDto) {
    const billerCode = query.billerCode?.trim().toUpperCase();
    const reports = await this.prisma.reconciliationReport.findMany({
      where: {
        reportStatus: query.reportStatus,
        settlement: billerCode ? { biller: { code: billerCode } } : undefined,
      },
      include: {
        settlement: { include: { biller: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return reports.map((r) => ({
      ...this.serializeReport(r),
      billerCode: r.settlement.biller.code,
      fileName: r.settlement.fileName,
    }));
  }

  async getReportById(reportId: bigint) {
    const report = await this.prisma.reconciliationReport.findUnique({
      where: { id: reportId },
      include: {
        settlement: {
          include: {
            biller: true,
            records: { orderBy: { id: 'asc' } },
          },
        },
      },
    });
    if (!report) {
      throw new NotFoundException('Reconciliation report not found');
    }

    return {
      ...this.serializeReport(report),
      billerCode: report.settlement.biller.code,
      fileName: report.settlement.fileName,
      records: report.settlement.records.map((rec) =>
        this.serializeRecord(rec),
      ),
    };
  }

  async listDiscrepancies() {
    const records = await this.prisma.settlementRecord.findMany({
      where: {
        matchStatus: { not: MatchStatus.MATCHED },
      },
      include: {
        settlement: { include: { biller: true } },
        payment: true,
      },
      orderBy: { id: 'desc' },
      take: 200,
    });

    return records.map((rec) => ({
      ...this.serializeRecord(rec),
      billerCode: rec.settlement.biller.code,
      fileName: rec.settlement.fileName,
      paylinkStatus: rec.payment?.status ?? null,
    }));
  }

  private async reconcileWithinTx(
    tx: Prisma.TransactionClient,
    settlementId: bigint,
    billerId: bigint,
    items: ParsedSettlementItem[],
    reportDate: Date,
    actorUserId: bigint | null,
  ): Promise<ReconciliationReport> {
    const matchedPaymentIds = new Set<bigint>();
    const seenExternalReferences = new Set<string>();
    let matchedCount = 0;
    let unmatchedCount = 0;
    let totalDifference = Money.zero();

    for (const item of items) {
      if (seenExternalReferences.has(item.externalReference)) {
        unmatchedCount += 1;
        totalDifference = totalDifference.add(item.amount);
        await tx.settlementRecord.create({
          data: {
            settlementId,
            paymentId: null,
            externalReference: item.externalReference,
            paymentReference: item.paymentReference ?? null,
            amount: item.amount.toDecimal(),
            paymentStatus: item.paymentStatus,
            matchStatus: MatchStatus.STATUS_MISMATCH,
            discrepancyNote: `Duplicate settlement entry in file for ${item.externalReference}`,
          },
        });
        continue;
      }
      seenExternalReferences.add(item.externalReference);

      const payment = await this.findMatchingPayment(tx, billerId, item);
      if (!payment) {
        unmatchedCount += 1;
        totalDifference = totalDifference.add(item.amount);
        await tx.settlementRecord.create({
          data: {
            settlementId,
            paymentId: null,
            externalReference: item.externalReference,
            paymentReference: item.paymentReference ?? null,
            amount: item.amount.toDecimal(),
            paymentStatus: item.paymentStatus,
            matchStatus: MatchStatus.MISSING_IN_PAYLINK,
            discrepancyNote: `Settlement reference ${item.externalReference} not found in PayLink for biller`,
          },
        });
        continue;
      }

      if (matchedPaymentIds.has(payment.id)) {
        unmatchedCount += 1;
        totalDifference = totalDifference.add(item.amount);
        await tx.settlementRecord.create({
          data: {
            settlementId,
            paymentId: payment.id,
            externalReference: item.externalReference,
            paymentReference: payment.referenceNo,
            amount: item.amount.toDecimal(),
            paymentStatus: item.paymentStatus,
            matchStatus: MatchStatus.STATUS_MISMATCH,
            discrepancyNote: `Duplicate settlement entry referencing PayLink payment ${payment.referenceNo}`,
          },
        });
        continue;
      }
      matchedPaymentIds.add(payment.id);

      const evaluation = this.evaluatePaymentMatch(payment, item);
      if (evaluation.matchStatus === MatchStatus.MATCHED) {
        matchedCount += 1;
      } else {
        unmatchedCount += 1;
        totalDifference = totalDifference.add(evaluation.difference);
      }

      await tx.settlementRecord.create({
        data: {
          settlementId,
          paymentId: payment.id,
          externalReference: item.externalReference,
          paymentReference: payment.referenceNo,
          amount: item.amount.toDecimal(),
          paymentStatus: item.paymentStatus,
          matchStatus: evaluation.matchStatus,
          discrepancyNote: evaluation.discrepancyNote,
        },
      });
    }

    // Detect COMPLETED PayLink payments for this biller on reportDate that were missing from biller settlement file
    const dayStart = new Date(reportDate.toISOString());
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const completedForDay = await tx.payment.findMany({
      where: {
        status: PaymentStatus.COMPLETED,
        service: { billerId },
        createdAt: { gte: dayStart, lt: dayEnd },
      },
    });

    for (const pay of completedForDay) {
      if (matchedPaymentIds.has(pay.id)) {
        continue;
      }
      const payAmount = Money.of(pay.amount);
      unmatchedCount += 1;
      totalDifference = totalDifference.add(payAmount);
      await tx.settlementRecord.create({
        data: {
          settlementId,
          paymentId: pay.id,
          externalReference: pay.billerReference ?? pay.referenceNo,
          paymentReference: pay.referenceNo,
          amount: payAmount.toDecimal(),
          paymentStatus: 'MISSING_FROM_SETTLEMENT',
          matchStatus: MatchStatus.MISSING_IN_BILLER,
          discrepancyNote: `PayLink COMPLETED payment ${pay.referenceNo} (${payAmount.toString()} EGP) was not reported in settlement file`,
        },
      });
    }

    const reportStatus =
      unmatchedCount === 0 ? 'BALANCED' : 'DISCREPANCY_FOUND';

    const report = await tx.reconciliationReport.create({
      data: {
        settlementId,
        reportDate,
        matchedCount,
        unmatchedCount,
        totalDifference: totalDifference.toDecimal(),
        reportStatus,
      },
    });

    await tx.settlementFile.update({
      where: { id: settlementId },
      data: { fileStatus: SettlementFileStatus.PROCESSED },
    });

    await this.auditService.record(
      {
        actorUserId: actorUserId ?? undefined,
        action: 'RECONCILIATION_COMPLETED',
        entityType: 'RECONCILIATION_REPORT',
        entityReference: report.id.toString(),
        reason: `Reconciliation finished (${reportStatus}): matched=${matchedCount}, unmatched=${unmatchedCount}, diff=${totalDifference.toString()}`,
        metadata: {
          settlementId: settlementId.toString(),
          matchedCount,
          unmatchedCount,
          totalDifference: totalDifference.toString(),
        },
      },
      tx,
    );

    return report;
  }

  private async findMatchingPayment(
    tx: Prisma.TransactionClient,
    billerId: bigint,
    item: ParsedSettlementItem,
  ): Promise<Payment | null> {
    if (item.paymentReference) {
      const byRef = await tx.payment.findFirst({
        where: {
          referenceNo: item.paymentReference,
          service: { billerId },
        },
      });
      if (byRef) {
        return byRef;
      }
    }

    return tx.payment.findFirst({
      where: {
        service: { billerId },
        OR: [
          { billerReference: item.externalReference },
          { referenceNo: item.externalReference },
        ],
      },
    });
  }

  private evaluatePaymentMatch(
    payment: Payment,
    item: ParsedSettlementItem,
  ): {
    matchStatus: MatchStatus;
    discrepancyNote: string | null;
    difference: Money;
  } {
    const fileSettled = isSettlementSettledStatus(item.paymentStatus);
    const fileRefunded = item.paymentStatus === 'REFUNDED';
    const fileFailed =
      item.paymentStatus === 'FAILED' ||
      item.paymentStatus === 'REFUSED' ||
      item.paymentStatus === 'DECLINED';

    const payAmount = Money.of(payment.amount);

    if (fileSettled && payment.status !== PaymentStatus.COMPLETED) {
      return {
        matchStatus: MatchStatus.STATUS_MISMATCH,
        discrepancyNote: `Settlement reports ${item.paymentStatus} while PayLink considers payment ${payment.referenceNo} ${payment.status} (manual support resolution required)`,
        difference: item.amount,
      };
    }

    if (
      fileFailed &&
      (payment.status === PaymentStatus.COMPLETED ||
        payment.status === PaymentStatus.REFUNDED)
    ) {
      return {
        matchStatus: MatchStatus.STATUS_MISMATCH,
        discrepancyNote: `Settlement reports ${item.paymentStatus} while PayLink status is ${payment.status}`,
        difference: payAmount,
      };
    }

    if (fileRefunded && payment.status !== PaymentStatus.REFUNDED) {
      return {
        matchStatus: MatchStatus.STATUS_MISMATCH,
        discrepancyNote: `Settlement reports REFUNDED while PayLink status is ${payment.status}`,
        difference: item.amount,
      };
    }

    if (!item.amount.equals(payAmount)) {
      const diff = item.amount.gt(payAmount)
        ? item.amount.subtract(payAmount)
        : payAmount.subtract(item.amount);
      return {
        matchStatus: MatchStatus.AMOUNT_MISMATCH,
        discrepancyNote: `Amount mismatch on ${payment.referenceNo}: settlement=${item.amount.toString()} vs paylink=${payAmount.toString()}`,
        difference: diff,
      };
    }

    return {
      matchStatus: MatchStatus.MATCHED,
      discrepancyNote: null,
      difference: Money.zero(),
    };
  }

  private parseUtcDateOnly(value: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new BadRequestException(
        `Invalid date format "${value}"; expected YYYY-MM-DD`,
      );
    }
    return new Date(`${value}T00:00:00.000Z`);
  }

  private serializeReport(r: ReconciliationReport) {
    return {
      id: r.id.toString(),
      settlementId: r.settlementId.toString(),
      reportDate: r.reportDate.toISOString().slice(0, 10),
      matchedCount: r.matchedCount,
      unmatchedCount: r.unmatchedCount,
      totalDifference: Money.of(r.totalDifference).toString(),
      reportStatus: r.reportStatus,
      createdAt: r.createdAt,
    };
  }

  private serializeRecord(rec: SettlementRecord) {
    return {
      id: rec.id.toString(),
      settlementId: rec.settlementId.toString(),
      paymentId: rec.paymentId?.toString() ?? null,
      externalReference: rec.externalReference,
      paymentReference: rec.paymentReference,
      amount: Money.of(rec.amount).toString(),
      paymentStatus: rec.paymentStatus,
      matchStatus: rec.matchStatus,
      discrepancyNote: rec.discrepancyNote,
    };
  }
}
