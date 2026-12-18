import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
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

    const canUseSingleSqlFastPath =
      typeof (this.prisma as { $queryRaw?: unknown }).$queryRaw ===
        'function' &&
      typeof this.walletService.holdFundsAtomicForUser === 'function' &&
      typeof this.walletService.captureHoldAtomic === 'function';

    let preparedPayment: Payment;
    try {
      if (canUseSingleSqlFastPath && !inquiryId && fraudDecision.allowed) {
        preparedPayment = await this.preparePaymentWithHoldSingleSql({
          actorUserId,
          customerUserId,
          agentId,
          serviceId: service.id,
          idempotencyKey,
          requestHash,
          customerReference: dto.customerReference.trim(),
          amount,
          fee,
          total,
        });
      } else {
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
      }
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

    if (
      canUseSingleSqlFastPath &&
      !preparedPayment.agentId &&
      billerResponse.outcome === 'COMPLETED'
    ) {
      const fastFinalized = await this.finalizeCompletedPaymentSingleSql(
        preparedPayment,
        actorUserId,
        billerResponse.billerReference,
      );
      if (fastFinalized) {
        return {
          duplicate: false,
          payment: this.serializePayment(fastFinalized),
        };
      }
    }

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
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
      return false;
    }
    if (error.code === 'P2002') {
      return true;
    }
    if (error.code === 'P2010') {
      const metaCode = (error.meta as { code?: string } | undefined)?.code;
      return metaCode === '23505';
    }
    return false;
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

  /**
   * Executes payment creation, state validation, wallet FOR UPDATE hold, payment_holds,
   * dual ledger entries, and audit log inside one atomic PostgreSQL CTE statement,
   * removing interactive BEGIN/COMMIT waits without relaxing wallet locking or idempotency.
   */
  private async preparePaymentWithHoldSingleSql(input: {
    actorUserId: bigint;
    customerUserId: bigint;
    agentId: bigint | null;
    serviceId: bigint;
    idempotencyKey: string;
    requestHash: string;
    customerReference: string;
    amount: Money;
    fee: Money;
    total: Money;
  }): Promise<Payment> {
    const heldStatus = this.stateMachine.transition(
      PaymentStatus.INITIATED,
      PaymentStatus.FUNDS_HELD,
    );
    const sentStatus = this.stateMachine.transition(
      heldStatus,
      PaymentStatus.SENT_TO_BILLER,
    );
    const rejectedStatus = this.stateMachine.transition(
      PaymentStatus.INITIATED,
      PaymentStatus.REJECTED,
    );

    const referenceNo = `PAY-${randomUUID()}`;
    const amtStr = input.amount.toString();
    const feeStr = input.fee.toString();
    const totalStr = input.total.toString();
    const negTotalStr = input.total.negate().toString();

    const rows = await this.prisma.$queryRaw<Payment[]>`
      WITH locked_wallet AS (
        SELECT id, user_id, currency, status, available_balance, held_balance
        FROM wallets
        WHERE user_id = ${input.customerUserId}
        FOR UPDATE
      ),
      wallet_ok AS (
        SELECT id, user_id, currency, status, available_balance, held_balance,
               (available_balance >= CAST(${totalStr} AS DECIMAL(18,2))) AS has_funds
        FROM locked_wallet
        WHERE status = 'ACTIVE'::"WalletStatus"
      ),
      ins_payment AS (
        INSERT INTO payments (
          reference_no, user_id, agent_id, service_id, inquiry_id,
          idempotency_key, request_hash, customer_reference,
          amount, fee, total, status, failure_reason, updated_at
        )
        SELECT
          ${referenceNo}, ${input.customerUserId}, ${input.agentId}, ${input.serviceId}, NULL,
          ${input.idempotencyKey}, ${input.requestHash}, ${input.customerReference},
          CAST(${amtStr} AS DECIMAL(18,2)), CAST(${feeStr} AS DECIMAL(18,2)), CAST(${totalStr} AS DECIMAL(18,2)),
          CASE WHEN wo.has_funds THEN ${sentStatus}::"PaymentStatus" ELSE ${rejectedStatus}::"PaymentStatus" END,
          CASE
            WHEN wo.has_funds THEN NULL
            ELSE 'Insufficient wallet balance: available ' || to_char(wo.available_balance, 'FM999999999999990.00') || ' EGP, required ' || ${totalStr} || ' EGP'
          END,
          NOW()
        FROM wallet_ok wo
        RETURNING
          id, reference_no AS "referenceNo", user_id AS "userId", agent_id AS "agentId",
          service_id AS "serviceId", inquiry_id AS "inquiryId", idempotency_key AS "idempotencyKey",
          request_hash AS "requestHash", biller_reference AS "billerReference",
          customer_reference AS "customerReference", amount, fee, total, status,
          failure_reason AS "failureReason", retry_count AS "retryCount",
          next_retry_at AS "nextRetryAt", created_at AS "createdAt", updated_at AS "updatedAt"
      ),
      updated_wallet AS (
        UPDATE wallets w
        SET available_balance = wo.available_balance - CAST(${totalStr} AS DECIMAL(18,2)),
            held_balance = wo.held_balance + CAST(${totalStr} AS DECIMAL(18,2)),
            version = w.version + 1,
            updated_at = NOW()
        FROM wallet_ok wo
        WHERE w.id = wo.id AND wo.has_funds
        RETURNING w.id, w.available_balance AS next_available, w.held_balance AS next_held
      ),
      ins_hold AS (
        INSERT INTO payment_holds (payment_id, wallet_id, amount, status)
        SELECT p.id, uw.id, CAST(${totalStr} AS DECIMAL(18,2)), 'HELD'::"HoldStatus"
        FROM ins_payment p
        CROSS JOIN updated_wallet uw
      ),
      ins_ledger AS (
        INSERT INTO ledger_entries (wallet_id, payment_id, entry_type, balance_type, amount, balance_after, reference)
        SELECT uw.id, p.id, 'HOLD_RESERVE'::"LedgerEntryType", v.balance_type::"BalanceType", v.delta, v.balance_after,
               'PAY:' || p.id::text || ':HOLD_RESERVE:' || v.balance_type
        FROM ins_payment p
        CROSS JOIN updated_wallet uw
        CROSS JOIN LATERAL (
          VALUES
            ('AVAILABLE', CAST(${negTotalStr} AS DECIMAL(18,2)), uw.next_available),
            ('HELD',      CAST(${totalStr} AS DECIMAL(18,2)),    uw.next_held)
        ) AS v(balance_type, delta, balance_after)
      ),
      ins_audit AS (
        INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_reference, reason, metadata)
        SELECT
          ${input.actorUserId},
          CASE WHEN wo.has_funds THEN 'FUNDS_HELD' ELSE 'PAYMENT_REJECTED_BALANCE' END,
          'PAYMENT',
          p.id::text,
          CASE WHEN wo.has_funds THEN 'Reserve funds prior to calling biller' ELSE p."failureReason" END,
          CASE
            WHEN wo.has_funds THEN jsonb_build_object('walletId', wo.id::text, 'amount', ${totalStr}::text)
            ELSE CAST(NULL AS JSONB)
          END
        FROM ins_payment p
        CROSS JOIN wallet_ok wo
      )
      SELECT * FROM ins_payment
    `;

    if (rows[0]) {
      return rows[0];
    }

    const wallet = await this.prisma.wallet.findUnique({
      where: { userId: input.customerUserId },
    });
    if (!wallet) {
      throw new NotFoundException('Customer wallet not found');
    }
    throw new ConflictException(`Wallet is ${wallet.status}`);
  }

  /**
   * Captures held funds, writes ledger & audit rows, transitions the payment to COMPLETED,
   * and records the payment.completed outbox event in one atomic SQL statement.
   * Returns null if a concurrent async callback already transitioned the payment out of SENT_TO_BILLER.
   */
  private async finalizeCompletedPaymentSingleSql(
    preparedPayment: Payment,
    actorUserId: bigint,
    billerReference?: string,
  ): Promise<Payment | null> {
    const nextStatus = this.stateMachine.transition(
      PaymentStatus.SENT_TO_BILLER,
      PaymentStatus.COMPLETED,
    );
    const paymentIdStr = preparedPayment.id.toString();
    const eventId = randomUUID();
    const outboxPayload = JSON.stringify({
      paymentId: paymentIdStr,
      referenceNo: preparedPayment.referenceNo,
      userId: preparedPayment.userId.toString(),
      status: nextStatus,
      amount: Money.of(preparedPayment.amount).toString(),
      fee: Money.of(preparedPayment.fee).toString(),
      total: Money.of(preparedPayment.total).toString(),
      failureReason: preparedPayment.failureReason,
    });
    const billerRefParam = billerReference ?? null;

    const rows = await this.prisma.$queryRaw<
      Array<Payment & { lockedStatus: PaymentStatus }>
    >`
      WITH locked_payment AS (
        SELECT id, status, biller_reference
        FROM payments
        WHERE id = ${preparedPayment.id}
        FOR UPDATE
      ),
      target_hold AS (
        SELECT h.id, h.payment_id, h.wallet_id, h.amount, h.status
        FROM payment_holds h
        JOIN locked_payment lp ON lp.id = h.payment_id
        WHERE lp.status = 'SENT_TO_BILLER'::"PaymentStatus"
      ),
      locked_wallet AS (
        SELECT w.id, w.user_id, w.currency, w.status, w.available_balance, w.held_balance,
               th.id AS hold_id, th.amount AS hold_amount, th.status AS hold_status
        FROM target_hold th
        JOIN wallets w ON w.id = th.wallet_id
        FOR UPDATE OF w
      ),
      updated_wallet AS (
        UPDATE wallets w
        SET held_balance = lw.held_balance - lw.hold_amount,
            version = w.version + 1,
            updated_at = NOW()
        FROM locked_wallet lw
        WHERE w.id = lw.id
          AND lw.hold_status = 'HELD'::"HoldStatus"
          AND lw.status = 'ACTIVE'::"WalletStatus"
          AND lw.held_balance >= lw.hold_amount
        RETURNING w.id, w.held_balance AS next_held, lw.hold_id, lw.hold_amount
      ),
      upd_hold AS (
        UPDATE payment_holds ph
        SET status = 'CAPTURED'::"HoldStatus"
        FROM updated_wallet uw
        WHERE ph.id = uw.hold_id
      ),
      ins_ledger AS (
        INSERT INTO ledger_entries (wallet_id, payment_id, entry_type, balance_type, amount, balance_after, reference)
        SELECT uw.id, ${preparedPayment.id}, 'CHARGE_CAPTURE'::"LedgerEntryType", 'HELD'::"BalanceType",
               -uw.hold_amount, uw.next_held, 'PAY:' || ${paymentIdStr} || ':CHARGE_CAPTURE:HELD'
        FROM updated_wallet uw
      ),
      ins_audit AS (
        INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_reference, reason, metadata)
        SELECT ${actorUserId}, 'HOLD_CAPTURED', 'PAYMENT', ${paymentIdStr},
               'Finalize charge on completed payment',
               jsonb_build_object('walletId', uw.id::text, 'amount', to_char(uw.hold_amount, 'FM999999999999990.00'))
        FROM updated_wallet uw
      ),
      upd_payment AS (
        UPDATE payments p
        SET status = ${nextStatus}::"PaymentStatus",
            biller_reference = COALESCE(${billerRefParam}, p.biller_reference),
            next_retry_at = NULL,
            updated_at = NOW()
        FROM updated_wallet uw
        WHERE p.id = ${preparedPayment.id}
        RETURNING
          p.id, p.reference_no AS "referenceNo", p.user_id AS "userId", p.agent_id AS "agentId",
          p.service_id AS "serviceId", p.inquiry_id AS "inquiryId", p.idempotency_key AS "idempotencyKey",
          p.request_hash AS "requestHash", p.biller_reference AS "billerReference",
          p.customer_reference AS "customerReference", p.amount, p.fee, p.total, p.status,
          p.failure_reason AS "failureReason", p.retry_count AS "retryCount",
          p.next_retry_at AS "nextRetryAt", p.created_at AS "createdAt", p.updated_at AS "updatedAt"
      ),
      ins_outbox AS (
        INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload)
        SELECT ${eventId}, 'payment.completed', up.id::text, CAST(${outboxPayload} AS JSONB)
        FROM upd_payment up
      )
      SELECT lp.status AS "lockedStatus", up.*
      FROM locked_payment lp
      LEFT JOIN upd_payment up ON up.id = lp.id
    `;

    const row = rows[0];
    if (!row) {
      throw new NotFoundException('Payment disappeared');
    }
    if (row.id) {
      return row;
    }
    return null;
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
