import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Payment, PaymentStatus, Prisma } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  InsufficientWalletBalanceException,
  WalletService,
} from '../accounts/wallet.service';
import { PaymentStateMachine } from './domain/payment-state-machine';

export class IdempotencyConflictException extends ConflictException {
  constructor() {
    super(
      'Idempotency key has already been used with a different payment payload',
    );
  }
}

export interface InitiatePaymentInput {
  userId: bigint;
  serviceId: bigint;
  idempotencyKey: string;
  customerReference: string;
  amount: Money;
  fee?: Money;
  agentId?: bigint;
  inquiryId?: bigint;
}

export interface InitiatePaymentResult {
  payment: Payment;
  duplicate: boolean;
}

@Injectable()
export class IdempotentPaymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly stateMachine: PaymentStateMachine,
    private readonly auditService: AuditService,
  ) {}

  computeRequestHash(input: InitiatePaymentInput): string {
    const fee = input.fee ?? Money.zero();
    const canonical = JSON.stringify({
      userId: input.userId.toString(),
      serviceId: input.serviceId.toString(),
      customerReference: input.customerReference.trim(),
      amount: input.amount.toString(),
      fee: fee.toString(),
      agentId: input.agentId ? input.agentId.toString() : null,
      inquiryId: input.inquiryId ? input.inquiryId.toString() : null,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  async initiatePayment(
    input: InitiatePaymentInput,
  ): Promise<InitiatePaymentResult> {
    if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
      throw new BadRequestException('idempotencyKey is required');
    }
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Payment amount must be positive');
    }

    const fee = input.fee ?? Money.zero();
    if (fee.isNegative()) {
      throw new BadRequestException('Fee cannot be negative');
    }

    const total = input.amount.add(fee);
    const requestHash = this.computeRequestHash(input);

    const existing = await this.findByIdempotencyKey(
      input.userId,
      input.idempotencyKey,
    );
    if (existing) {
      return this.resolveDuplicate(existing, requestHash);
    }

    try {
      const created = await this.prisma.runInTransaction(async (tx) => {
        const wallet = await tx.wallet.findUnique({
          where: { userId: input.userId },
        });
        if (!wallet) {
          throw new NotFoundException('Wallet not found for customer');
        }

        const referenceNo = `PAY-${randomUUID()}`;
        const initiated = await tx.payment.create({
          data: {
            referenceNo,
            userId: input.userId,
            agentId: input.agentId ?? null,
            serviceId: input.serviceId,
            inquiryId: input.inquiryId ?? null,
            idempotencyKey: input.idempotencyKey,
            requestHash,
            customerReference: input.customerReference.trim(),
            amount: input.amount.toDecimal(),
            fee: fee.toDecimal(),
            total: total.toDecimal(),
            status: PaymentStatus.INITIATED,
          },
        });

        try {
          await this.walletService.holdFunds(
            {
              walletId: wallet.id,
              paymentId: initiated.id,
              amount: total,
              actorUserId: input.agentId ?? input.userId,
            },
            tx,
          );

          const nextStatus = this.stateMachine.transition(
            initiated.status,
            PaymentStatus.FUNDS_HELD,
          );

          return tx.payment.update({
            where: { id: initiated.id },
            data: { status: nextStatus },
          });
        } catch (error: unknown) {
          if (error instanceof InsufficientWalletBalanceException) {
            const rejectedStatus = this.stateMachine.transition(
              initiated.status,
              PaymentStatus.REJECTED,
            );

            await this.auditService.record(
              {
                actorUserId: input.agentId ?? input.userId,
                action: 'PAYMENT_REJECTED',
                entityType: 'PAYMENT',
                entityReference: initiated.id.toString(),
                reason: error.message,
              },
              tx,
            );

            return tx.payment.update({
              where: { id: initiated.id },
              data: {
                status: rejectedStatus,
                failureReason: error.message,
              },
            });
          }
          throw error;
        }
      });

      return { payment: created, duplicate: false };
    } catch (error: unknown) {
      if (this.isUniqueViolation(error)) {
        const recovered = await this.findByIdempotencyKey(
          input.userId,
          input.idempotencyKey,
        );
        if (recovered) {
          return this.resolveDuplicate(recovered, requestHash);
        }
      }
      throw error;
    }
  }

  private findByIdempotencyKey(userId: bigint, idempotencyKey: string) {
    return this.prisma.payment.findUnique({
      where: {
        userId_idempotencyKey: {
          userId,
          idempotencyKey,
        },
      },
    });
  }

  private resolveDuplicate(
    existing: Payment,
    requestHash: string,
  ): InitiatePaymentResult {
    if (existing.requestHash !== requestHash) {
      throw new IdempotencyConflictException();
    }
    return { payment: existing, duplicate: true };
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
