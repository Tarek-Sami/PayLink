import { Injectable } from '@nestjs/common';
import { PaymentStatus } from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';

@Injectable()
export class AdminStatsService {
  constructor(private readonly prisma: PrismaService) {}

  async getDailyStats(dateInput?: string) {
    const target = dateInput ? new Date(`${dateInput}T00:00:00.000Z`) : new Date();
    const dayStart = new Date(target);
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const payments = await this.prisma.payment.findMany({
      where: {
        createdAt: { gte: dayStart, lt: dayEnd },
      },
      include: {
        service: { include: { biller: true } },
        commission: true,
      },
    });

    let completedCount = 0;
    let failedCount = 0;
    let rejectedCount = 0;
    let refundedCount = 0;
    let totalVolume = Money.zero();
    let feesEarned = Money.zero();
    let commissionsPaid = Money.zero();

    const perBiller = new Map<
      string,
      {
        billerCode: string;
        billerName: string;
        totalPayments: number;
        completedPayments: number;
        failedPayments: number;
        feesEarned: Money;
        commissionsPaid: Money;
      }
    >();

    for (const p of payments) {
      const code = p.service.biller.code;
      const entry = perBiller.get(code) ?? {
        billerCode: code,
        billerName: p.service.biller.name,
        totalPayments: 0,
        completedPayments: 0,
        failedPayments: 0,
        feesEarned: Money.zero(),
        commissionsPaid: Money.zero(),
      };
      entry.totalPayments += 1;

      if (p.status === PaymentStatus.COMPLETED) {
        completedCount += 1;
        entry.completedPayments += 1;
        totalVolume = totalVolume.add(p.amount);
        feesEarned = feesEarned.add(p.fee);
        entry.feesEarned = entry.feesEarned.add(p.fee);
      } else if (p.status === PaymentStatus.FAILED) {
        failedCount += 1;
        entry.failedPayments += 1;
      } else if (p.status === PaymentStatus.REJECTED) {
        rejectedCount += 1;
      } else if (p.status === PaymentStatus.REFUNDED) {
        refundedCount += 1;
      }

      if (p.commission) {
        commissionsPaid = commissionsPaid.add(p.commission.amount);
        entry.commissionsPaid = entry.commissionsPaid.add(p.commission.amount);
      }

      perBiller.set(code, entry);
    }

    return {
      date: dayStart.toISOString().slice(0, 10),
      totalPayments: payments.length,
      completedPayments: completedCount,
      failedPayments: failedCount,
      rejectedPayments: rejectedCount,
      refundedPayments: refundedCount,
      totalVolume: totalVolume.toString(),
      feesEarned: feesEarned.toString(),
      commissionsPaid: commissionsPaid.toString(),
      byBiller: Array.from(perBiller.values()).map((b) => ({
        billerCode: b.billerCode,
        billerName: b.billerName,
        totalPayments: b.totalPayments,
        completedPayments: b.completedPayments,
        failedPayments: b.failedPayments,
        feesEarned: b.feesEarned.toString(),
        commissionsPaid: b.commissionsPaid.toString(),
      })),
    };
  }

  async listAuditLogs(limit = 50) {
    const logs = await this.prisma.auditLog.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(limit, 1), 200),
    });

    return logs.map((log) => ({
      id: log.id.toString(),
      actorUserId: log.actorUserId?.toString() ?? null,
      action: log.action,
      entityType: log.entityType,
      entityReference: log.entityReference,
      reason: log.reason,
      metadata: log.metadata,
      createdAt: log.createdAt,
    }));
  }
}
