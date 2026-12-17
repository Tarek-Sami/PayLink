import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InquiryStatus,
  Payment,
  PaymentStatus,
  Prisma,
  UserRole,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  InsufficientWalletBalanceException,
  WalletService,
} from '../accounts/wallet.service';
import { CatalogService } from '../catalog/catalog.service';
import { CommissionService } from '../fees/commission.service';
import { FeeService } from '../fees/fee.service';
import { FraudCheckService } from '../fraud/fraud-check.service';
import {
  MAX_REQUERY_ATTEMPTS,
  REQUERY_DELAYS_MS,
} from './domain/payment-requery-policy';
import { PaymentStateMachine } from './domain/payment-state-machine';
import { CreatePaymentDto, SearchPaymentsQueryDto } from './dto/payments.dto';
import { IdempotencyConflictException } from './idempotent-payment.service';
import {
  BILLER_GATEWAY,
  type BillerGatewayPort,
  type VerifiedBillerCallback,
} from './ports/biller-gateway.port';

interface LockedRow {
  id: bigint;
}

@Injectable()
export class PaymentOrchestrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogService: CatalogService,
    private readonly feeService: FeeService,
    private readonly fraudCheckService: FraudCheckService,
    private readonly walletService: WalletService,
    private readonly commissionService: CommissionService,
    private readonly stateMachine: PaymentStateMachine,
    private readonly auditService: AuditService,
    @Inject(BILLER_GATEWAY)
    private readonly billerGateway: BillerGatewayPort,
  ) {}

  async payBill(
    actorUserId: bigint,
    actorRole: UserRole,
    dto: CreatePaymentDto,
    headerIdempotencyKey?: string,
  ) {
    const idempotencyKey = (
      headerIdempotencyKey ??
      dto.idempotencyKey ??
      ''
    ).trim();
    if (!idempotencyKey) {
      throw new BadRequestException(
        'Idempotency key is required (Idempotency-Key header or body.idempotencyKey)',
      );
    }

    let customerUserId = actorUserId;
    let agentId: bigint | null = null;
    if (actorRole === UserRole.AGENT) {
      if (!dto.customerId) {
        throw new BadRequestException(
          'customerId is required when an agent submits a customer payment',
        );
      }
      customerUserId = BigInt(dto.customerId);
      agentId = actorUserId;
    } else if (dto.customerId && BigInt(dto.customerId) !== actorUserId) {
      throw new ForbiddenException(
        'Customers can only pay using their own account',
      );
    }

    const serviceId = BigInt(dto.serviceId);
    const amount = Money.of(dto.amount);
    if (!amount.isPositive()) {
      throw new BadRequestException('Payment amount must be positive');
    }

    const requestHash = this.computeRequestHash({
      userId: customerUserId,
      agentId,
      serviceId,
      customerReference: dto.customerReference.trim(),
      amount,
      inquiryId: dto.inquiryId ? BigInt(dto.inquiryId) : null,
    });

    const existing = await this.prisma.payment.findUnique({
      where: {
        userId_idempotencyKey: { userId: customerUserId, idempotencyKey },
      },
    });
    if (existing) {
      return this.returnExistingOrConflict(existing, requestHash);
    }

    const service = await this.catalogService.getActiveServiceOrThrow(serviceId);
    this.catalogService.validatePaymentAmountAndInputs(
      service,
      amount,
      dto.inputPayload,
    );

    const inquiryId = dto.inquiryId ? BigInt(dto.inquiryId) : null;
    if (inquiryId) {
      const inquiry = await this.prisma.billInquiry.findUnique({
        where: { id: inquiryId },
      });
      if (!inquiry || inquiry.userId !== customerUserId) {
        throw new NotFoundException('Bill inquiry not found for customer');
      }
      if (inquiry.serviceId !== service.id) {
        throw new BadRequestException(
          'Bill inquiry does not match selected service',
        );
      }
    }

    const feeResult = await this.feeService.calculateFee({
      billerId: service.billerId,
      serviceId: service.id,
      amount,
    });
    const fee = feeResult.fee;
    const total = amount.add(fee);

    const fraudDecision = await this.fraudCheckService.evaluate({
      userId: customerUserId,
      amount,
    });

    let preparedPayment: Payment;
    try {
      preparedPayment = await this.prisma.runInTransaction(async (tx) => {
        const created = await tx.payment.create({
          data: {
            referenceNo: `PAY-${randomUUID()}`,
            userId: customerUserId,
            agentId,
            serviceId: service.id,
            inquiryId,
            idempotencyKey,
            requestHash,
            customerReference: dto.customerReference.trim(),
            amount: amount.toDecimal(),
            fee: fee.toDecimal(),
            total: total.toDecimal(),
            status: PaymentStatus.INITIATED,
          },
        });

        if (inquiryId) {
          await tx.billInquiry.update({
            where: { id: inquiryId },
            data: { status: InquiryStatus.CONSUMED },
          });
        }

        if (!fraudDecision.allowed) {
          const rejectedStatus = this.stateMachine.transition(
            created.status,
            PaymentStatus.REJECTED,
          );
          await this.auditService.record(
            {
              actorUserId,
              action: 'PAYMENT_REJECTED_FRAUD',
              entityType: 'PAYMENT',
              entityReference: created.id.toString(),
              reason: fraudDecision.reason ?? 'Fraud or limit check failed',
            },
            tx,
          );
          return tx.payment.update({
            where: { id: created.id },
            data: {
              status: rejectedStatus,
              failureReason: fraudDecision.reason,
            },
          });
        }

        try {
          if (typeof this.walletService.holdFundsAtomicForUser === 'function') {
            await this.walletService.holdFundsAtomicForUser(
              {
                userId: customerUserId,
                paymentId: created.id,
                amount: total,
                actorUserId,
              },
              tx,
            );
          } else {
            const wallet = await tx.wallet.findUnique({
              where: { userId: customerUserId },
            });
            if (!wallet) {
              throw new NotFoundException('Customer wallet not found');
            }
            await this.walletService.holdFunds(
              {
                walletId: wallet.id,
                paymentId: created.id,
                amount: total,
                actorUserId,
              },
              tx,
            );
          }

          const heldStatus = this.stateMachine.transition(
            created.status,
            PaymentStatus.FUNDS_HELD,
          );
          const sentStatus = this.stateMachine.transition(
            heldStatus,
            PaymentStatus.SENT_TO_BILLER,
          );

          return tx.payment.update({
            where: { id: created.id },
            data: { status: sentStatus },
          });
        } catch (error: unknown) {
          if (error instanceof InsufficientWalletBalanceException) {
            const rejectedStatus = this.stateMachine.transition(
              created.status,
              PaymentStatus.REJECTED,
            );
            await this.auditService.record(
              {
                actorUserId,
                action: 'PAYMENT_REJECTED_BALANCE',
                entityType: 'PAYMENT',
                entityReference: created.id.toString(),
                reason: error.message,
              },
              tx,
            );
            return tx.payment.update({
              where: { id: created.id },
              data: {
                status: rejectedStatus,
                failureReason: error.message,
              },
            });
          }
          throw error;
        }
      });
    } catch (error: unknown) {
      if (this.isUniqueViolation(error)) {
        const winner = await this.prisma.payment.findUnique({
          where: {
            userId_idempotencyKey: { userId: customerUserId, idempotencyKey },
          },
        });
        if (winner) {
          return this.returnExistingOrConflict(winner, requestHash);
        }
      }
      throw error;
    }

    if (preparedPayment.status === PaymentStatus.REJECTED) {
      return {
        duplicate: false,
        payment: this.serializePayment(preparedPayment),
      };
    }

    // Call biller outside DB lock
    const billerResponse = await this.billerGateway.pay({
      paymentId: preparedPayment.id,
      referenceNo: preparedPayment.referenceNo,
      billerCode: service.biller.code,
      protocol: service.biller.protocol,
      serviceCode: service.code,
      customerReference: preparedPayment.customerReference,
      amount,
      inputPayload: dto.inputPayload,
    });

    const finalized = await this.prisma.runInTransaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: bigint; status: PaymentStatus }[]>`
        SELECT id, status FROM payments WHERE id = ${preparedPayment.id} FOR UPDATE
      `;
      const lockedRow = locked[0];
      if (!lockedRow) {
        throw new NotFoundException('Payment disappeared');
      }
      // If a fast asynchronous callback already resolved the payment before HTTP return, preserve it
      const current =
        lockedRow.status === PaymentStatus.SENT_TO_BILLER
          ? preparedPayment
          : await tx.payment.findUnique({
              where: { id: preparedPayment.id },
            });
      if (!current) {
        throw new NotFoundException('Payment disappeared');
      }
      if (current.status !== PaymentStatus.SENT_TO_BILLER) {
        return current;
      }

      if (billerResponse.outcome === 'ACCEPTED') {
        await this.auditService.record(
          {
            actorUserId,
            action: 'PAYMENT_ACCEPTED_ASYNC',
            entityType: 'PAYMENT',
            entityReference: current.id.toString(),
            reason: 'Biller accepted asynchronous payment request',
            metadata: {
              billerReference: billerResponse.billerReference ?? null,
            },
          },
          tx,
        );
        return tx.payment.update({
          where: { id: current.id },
          data: { billerReference: billerResponse.billerReference ?? null },
        });
      }

      if (billerResponse.outcome === 'TIMEOUT') {
        return this.markUnknownWithinTx(
          tx,
          current,
          actorUserId,
          billerResponse.reason ?? 'Biller request timed out',
        );
      }

      return this.finalizeOutcomeWithinTx(tx, current, {
        outcome: billerResponse.outcome,
        actorUserId,
        billerReference: billerResponse.billerReference,
        reason: billerResponse.reason,
      });
    });

    return {
      duplicate: false,
      payment: this.serializePayment(finalized),
    };
  }

  async handleBillerCallback(
    billerCode: string,
    callback: VerifiedBillerCallback,
  ) {
    const paymentLookup = await this.prisma.payment.findUnique({
      where: { referenceNo: callback.referenceNo },
    });
    if (!paymentLookup) {
      throw new NotFoundException(
        `Payment not found for reference ${callback.referenceNo}`,
      );
    }

    try {
      const result = await this.prisma.runInTransaction(async (tx) => {
        await tx.$queryRaw<LockedRow[]>`
          SELECT id FROM payments WHERE id = ${paymentLookup.id} FOR UPDATE
        `;

        const existingEvent = await tx.callbackEvent.findUnique({
          where: { eventKey: callback.eventKey },
        });
        if (existingEvent) {
          const current = await tx.payment.findUnique({
            where: { id: paymentLookup.id },
          });
          return {
            status: 'IGNORED_DUPLICATE' as const,
            payment: current ?? paymentLookup,
          };
        }

        const current = await tx.payment.findUnique({
          where: { id: paymentLookup.id },
        });
        if (!current) {
          throw new NotFoundException('Payment not found');
        }

        const canApply =
          current.status === PaymentStatus.SENT_TO_BILLER ||
          current.status === PaymentStatus.UNKNOWN;

        if (!canApply) {
          await tx.callbackEvent.create({
            data: {
              paymentId: current.id,
              externalReference:
                callback.billerReference ??
                current.billerReference ??
                current.referenceNo,
              eventKey: callback.eventKey,
              eventType: `${billerCode.toUpperCase()}_CALLBACK`,
              eventStatus: 'IGNORED_TERMINAL',
              payload: callback.payload as Prisma.InputJsonValue,
            },
          });
          await this.auditService.record(
            {
              actorUserId: current.userId,
              action: 'CALLBACK_IGNORED_TERMINAL',
              entityType: 'PAYMENT',
              entityReference: current.id.toString(),
              reason: `Ignored out-of-order callback while payment was already ${current.status}`,
              metadata: { eventKey: callback.eventKey },
            },
            tx,
          );
          return { status: 'IGNORED_TERMINAL' as const, payment: current };
        }

        await tx.callbackEvent.create({
          data: {
            paymentId: current.id,
            externalReference:
              callback.billerReference ??
              current.billerReference ??
              current.referenceNo,
            eventKey: callback.eventKey,
            eventType: `${billerCode.toUpperCase()}_CALLBACK`,
            eventStatus: 'PROCESSED',
            payload: callback.payload as Prisma.InputJsonValue,
          },
        });

        const updated = await this.finalizeOutcomeWithinTx(tx, current, {
          outcome: callback.outcome,
          actorUserId: current.userId,
          billerReference: callback.billerReference,
          reason: callback.reason,
        });

        await this.auditService.record(
          {
            actorUserId: current.userId,
            action: 'CALLBACK_PROCESSED',
            entityType: 'PAYMENT',
            entityReference: current.id.toString(),
            reason: `Processed ${billerCode.toUpperCase()} callback (${callback.outcome})`,
            metadata: { eventKey: callback.eventKey },
          },
          tx,
        );

        return { status: 'PROCESSED' as const, payment: updated };
      });

      return {
        status: result.status,
        payment: this.serializePayment(result.payment),
      };
    } catch (error: unknown) {
      if (this.isUniqueViolation(error)) {
        const current = await this.prisma.payment.findUnique({
          where: { id: paymentLookup.id },
        });
        return {
          status: 'IGNORED_DUPLICATE' as const,
          payment: this.serializePayment(current ?? paymentLookup),
        };
      }
      throw error;
    }
  }

  async finalizeOutcomeWithinTx(
    tx: Prisma.TransactionClient,
    current: Payment,
    input: {
      outcome: 'COMPLETED' | 'FAILED';
      actorUserId: bigint;
      billerReference?: string;
      reason?: string;
    },
  ): Promise<Payment> {
    if (input.outcome === 'COMPLETED') {
      const nextStatus = this.stateMachine.transition(
        current.status,
        PaymentStatus.COMPLETED,
      );
      if (typeof this.walletService.captureHoldAtomic === 'function') {
        await this.walletService.captureHoldAtomic(
          { paymentId: current.id, actorUserId: input.actorUserId },
          tx,
        );
      } else {
        await this.walletService.captureHold(
          { paymentId: current.id, actorUserId: input.actorUserId },
          tx,
        );
      }
      const updated = await tx.payment.update({
        where: { id: current.id },
        data: {
          status: nextStatus,
          billerReference: input.billerReference ?? current.billerReference,
          nextRetryAt: null,
        },
      });
      await Promise.all([
        this.commissionService.awardCommission(
          { paymentId: current.id, actorUserId: input.actorUserId, payment: updated },
          tx,
        ),
        this.writeOutbox(tx, 'payment.completed', updated),
      ]);
      return updated;
    }

    const nextStatus = this.stateMachine.transition(
      current.status,
      PaymentStatus.FAILED,
    );
    await this.walletService.releaseHold(
      {
        paymentId: current.id,
        actorUserId: input.actorUserId,
        reason: input.reason ?? 'Biller refused payment',
      },
      tx,
    );
    const updated = await tx.payment.update({
      where: { id: current.id },
      data: {
        status: nextStatus,
        billerReference: input.billerReference ?? current.billerReference,
        failureReason: input.reason ?? 'Biller refused payment',
        nextRetryAt: null,
      },
    });
    await this.writeOutbox(tx, 'payment.failed', updated);
    return updated;
  }

  async markUnknownWithinTx(
    tx: Prisma.TransactionClient,
    current: Payment,
    actorUserId: bigint,
    reason: string,
    now: Date = new Date(),
  ): Promise<Payment> {
    const unknownStatus = this.stateMachine.transition(
      current.status,
      PaymentStatus.UNKNOWN,
    );
    const firstRequeryAt = new Date(now.getTime() + REQUERY_DELAYS_MS[0]);
    const updated = await tx.payment.update({
      where: { id: current.id },
      data: {
        status: unknownStatus,
        failureReason: reason,
        nextRetryAt: firstRequeryAt,
      },
    });
    await this.auditService.record(
      {
        actorUserId,
        action: 'PAYMENT_TIMEOUT_UNKNOWN',
        entityType: 'PAYMENT',
        entityReference: current.id.toString(),
        reason: 'Biller timed out; funds remain held pending status re-query',
        metadata: {
          maxAttempts: MAX_REQUERY_ATTEMPTS,
          nextRetryAt: firstRequeryAt.toISOString(),
        },
      },
      tx,
    );
    await this.writeOutbox(tx, 'payment.unknown', updated);
    return updated;
  }

  async getPaymentByReference(
    referenceNo: string,
    actorUserId: bigint,
    actorRole: UserRole,
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { referenceNo },
      include: {
        hold: true,
        commission: true,
        refundRequests: true,
        ledgerEntries: { orderBy: { createdAt: 'asc' } },
        callbackEvents: { orderBy: { receivedAt: 'asc' } },
      },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    const isSupportOrAdmin =
      actorRole === UserRole.SUPPORT || actorRole === UserRole.ADMIN;
    const isOwner =
      payment.userId === actorUserId || payment.agentId === actorUserId;
    if (!isSupportOrAdmin && !isOwner) {
      throw new ForbiddenException('Not authorized to view this payment');
    }

    return {
      ...this.serializePayment(payment),
      hold: payment.hold
        ? {
            id: payment.hold.id.toString(),
            status: payment.hold.status,
            amount: Money.of(payment.hold.amount).toString(),
            releasedAt: payment.hold.releasedAt,
          }
        : null,
      commission: payment.commission
        ? {
            id: payment.commission.id.toString(),
            amount: Money.of(payment.commission.amount).toString(),
            status: payment.commission.status,
          }
        : null,
      refundRequests: payment.refundRequests.map((r) => ({
        id: r.id.toString(),
        amount: Money.of(r.amount).toString(),
        status: r.status,
        reason: r.reason,
        requestedAt: r.requestedAt,
        reviewedAt: r.reviewedAt,
      })),
    };
  }

  async searchPayments(query: SearchPaymentsQueryDto) {
    const payments = await this.prisma.payment.findMany({
      where: {
        referenceNo: query.referenceNo?.trim() || undefined,
        status: query.status || undefined,
      },
      include: {
        service: { include: { biller: true } },
        hold: true,
        refundRequests: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return payments.map((p) => ({
      ...this.serializePayment(p),
      billerCode: p.service.biller.code,
      serviceCode: p.service.code,
      holdStatus: p.hold?.status ?? null,
      refundCount: p.refundRequests.length,
    }));
  }

  private computeRequestHash(input: {
    userId: bigint;
    agentId: bigint | null;
    serviceId: bigint;
    customerReference: string;
    amount: Money;
    inquiryId: bigint | null;
  }): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          userId: input.userId.toString(),
          agentId: input.agentId?.toString() ?? null,
          serviceId: input.serviceId.toString(),
          customerReference: input.customerReference,
          amount: input.amount.toString(),
          inquiryId: input.inquiryId?.toString() ?? null,
        }),
      )
      .digest('hex');
  }

  private returnExistingOrConflict(existing: Payment, requestHash: string) {
    if (existing.requestHash !== requestHash) {
      throw new IdempotencyConflictException();
    }
    return {
      duplicate: true,
      payment: this.serializePayment(existing),
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }

  private async writeOutbox(
    tx: Prisma.TransactionClient,
    eventType: string,
    payment: Payment,
  ) {
    await tx.outboxEvent.create({
      data: {
        eventId: randomUUID(),
        eventType,
        aggregateId: payment.id.toString(),
        payload: {
          paymentId: payment.id.toString(),
          referenceNo: payment.referenceNo,
          userId: payment.userId.toString(),
          status: payment.status,
          amount: Money.of(payment.amount).toString(),
          fee: Money.of(payment.fee).toString(),
          total: Money.of(payment.total).toString(),
          failureReason: payment.failureReason,
        },
      },
    });
  }

  private serializePayment(payment: Payment) {
    return {
      id: payment.id.toString(),
      referenceNo: payment.referenceNo,
      userId: payment.userId.toString(),
      agentId: payment.agentId?.toString() ?? null,
      serviceId: payment.serviceId.toString(),
      inquiryId: payment.inquiryId?.toString() ?? null,
      billerReference: payment.billerReference,
      customerReference: payment.customerReference,
      amount: Money.of(payment.amount).toString(),
      fee: Money.of(payment.fee).toString(),
      total: Money.of(payment.total).toString(),
      status: payment.status,
      failureReason: payment.failureReason,
      retryCount: payment.retryCount,
      nextRetryAt: payment.nextRetryAt,
      createdAt: payment.createdAt,
      updatedAt: payment.updatedAt,
    };
  }
}
