import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  RefundRequest,
  RefundStatus,
  UserRole,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import {
  CreateRefundRequestDto,
  RefundReviewDecision,
  ReviewRefundRequestDto,
} from './dto/payments.dto';

interface LockedIdRow {
  id: bigint;
}

@Injectable()
export class RefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly stateMachine: PaymentStateMachine,
    private readonly auditService: AuditService,
  ) {}

  async requestRefund(
    referenceNo: string,
    customerUserId: bigint,
    dto: CreateRefundRequestDto,
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { referenceNo },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }
    if (payment.userId !== customerUserId) {
      throw new ForbiddenException(
        'Only the payment owner can request a refund',
      );
    }
    if (payment.status !== PaymentStatus.COMPLETED) {
      throw new BadRequestException(
        `Refunds can only be requested for COMPLETED payments (current status: ${payment.status})`,
      );
    }

    try {
      const created = await this.prisma.runInTransaction(async (tx) => {
        const refund = await tx.refundRequest.create({
          data: {
            paymentId: payment.id,
            customerId: customerUserId,
            amount: payment.total,
            reason: dto.reason.trim(),
            status: RefundStatus.PENDING,
          },
        });

        await this.auditService.record(
          {
            actorUserId: customerUserId,
            action: 'REFUND_REQUESTED',
            entityType: 'REFUND',
            entityReference: refund.id.toString(),
            reason: dto.reason.trim(),
            metadata: {
              paymentId: payment.id.toString(),
              referenceNo: payment.referenceNo,
              amount: Money.of(payment.total).toString(),
            },
          },
          tx,
        );

        return refund;
      });

      return this.serializeRefund(created);
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'An active or processed refund request already exists for this payment',
        );
      }
      throw error;
    }
  }

  async reviewRefund(
    refundId: bigint,
    reviewerUserId: bigint,
    dto: ReviewRefundRequestDto,
  ) {
    const result = await this.prisma.runInTransaction(async (tx) => {
      await tx.$queryRaw<LockedIdRow[]>`
        SELECT id FROM refund_requests WHERE id = ${refundId} FOR UPDATE
      `;

      const refund = await tx.refundRequest.findUnique({
        where: { id: refundId },
      });
      if (!refund) {
        throw new NotFoundException('Refund request not found');
      }
      if (refund.status !== RefundStatus.PENDING) {
        throw new ConflictException(
          `Refund request has already been reviewed (${refund.status})`,
        );
      }

      if (dto.decision === RefundReviewDecision.REJECT) {
        const rejected = await tx.refundRequest.update({
          where: { id: refund.id },
          data: {
            status: RefundStatus.REJECTED,
            reviewedById: reviewerUserId,
            reviewedAt: new Date(),
          },
        });

        await this.auditService.record(
          {
            actorUserId: reviewerUserId,
            action: 'REFUND_REJECTED',
            entityType: 'REFUND',
            entityReference: refund.id.toString(),
            reason: dto.note?.trim() ?? 'Support rejected refund request',
          },
          tx,
        );

        return rejected;
      }

      await tx.$queryRaw<LockedIdRow[]>`
        SELECT id FROM payments WHERE id = ${refund.paymentId} FOR UPDATE
      `;

      const payment = await tx.payment.findUnique({
        where: { id: refund.paymentId },
      });
      if (!payment) {
        throw new NotFoundException('Payment not found');
      }
      if (payment.status !== PaymentStatus.COMPLETED) {
        throw new ConflictException(
          `Payment is no longer refundable (status: ${payment.status})`,
        );
      }

      const wallet = await tx.wallet.findUnique({
        where: { userId: refund.customerId },
      });
      if (!wallet) {
        throw new NotFoundException('Customer wallet not found');
      }

      const refundAmount = Money.of(refund.amount);
      await this.walletService.creditRefund(
        {
          walletId: wallet.id,
          refundId: refund.id,
          paymentId: payment.id,
          amount: refundAmount,
          actorUserId: reviewerUserId,
        },
        tx,
      );

      const nextPaymentStatus = this.stateMachine.transition(
        payment.status,
        PaymentStatus.REFUNDED,
      );
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: nextPaymentStatus },
      });

      const processed = await tx.refundRequest.update({
        where: { id: refund.id },
        data: {
          status: RefundStatus.PROCESSED,
          reviewedById: reviewerUserId,
          reviewedAt: new Date(),
        },
      });

      await this.auditService.record(
        {
          actorUserId: reviewerUserId,
          action: 'REFUND_PROCESSED',
          entityType: 'PAYMENT',
          entityReference: payment.id.toString(),
          reason: dto.note?.trim() ?? 'Support approved and processed refund',
          metadata: {
            refundId: refund.id.toString(),
            amount: refundAmount.toString(),
          },
        },
        tx,
      );

      await tx.outboxEvent.create({
        data: {
          eventId: randomUUID(),
          eventType: 'payment.refunded',
          aggregateId: payment.id.toString(),
          payload: {
            paymentId: payment.id.toString(),
            referenceNo: payment.referenceNo,
            refundId: refund.id.toString(),
            userId: payment.userId.toString(),
            amount: refundAmount.toString(),
          },
        },
      });

      return processed;
    });

    return this.serializeRefund(result);
  }

  async listRefunds(
    actorUserId: bigint,
    actorRole: UserRole,
    status?: RefundStatus,
  ) {
    const isStaff =
      actorRole === UserRole.SUPPORT || actorRole === UserRole.ADMIN;
    const refunds = await this.prisma.refundRequest.findMany({
      where: {
        customerId: isStaff ? undefined : actorUserId,
        status: status || undefined,
      },
      orderBy: { requestedAt: 'desc' },
    });
    return refunds.map((r) => this.serializeRefund(r));
  }

  private serializeRefund(refund: RefundRequest) {
    return {
      id: refund.id.toString(),
      paymentId: refund.paymentId.toString(),
      customerId: refund.customerId.toString(),
      reviewedById: refund.reviewedById?.toString() ?? null,
      amount: Money.of(refund.amount).toString(),
      reason: refund.reason,
      status: refund.status,
      requestedAt: refund.requestedAt,
      reviewedAt: refund.reviewedAt,
    };
  }
}
