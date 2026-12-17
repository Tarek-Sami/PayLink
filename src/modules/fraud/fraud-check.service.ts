import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { VerificationLevel } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { UpdatePaymentPolicyDto } from './dto/update-policy.dto';
import {
  AccountBlockedHandler,
  FraudCheckResult,
  PaymentLimitsHandler,
  VelocityCheckHandler,
} from './handlers/fraud-handler';

@Injectable()
export class FraudCheckService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async evaluate(input: {
    userId: bigint;
    amount: Money;
    now?: Date;
  }): Promise<FraudCheckResult> {
    const blockedHandler = new AccountBlockedHandler(this.prisma);
    const velocityHandler = new VelocityCheckHandler(
      this.prisma,
      this.auditService,
    );
    const limitsHandler = new PaymentLimitsHandler(this.prisma);

    blockedHandler.setNext(velocityHandler).setNext(limitsHandler);

    return blockedHandler.handle({
      userId: input.userId,
      amount: input.amount,
      now: input.now ?? new Date(),
    });
  }

  async updatePolicy(
    level: VerificationLevel,
    actorUserId: bigint,
    dto: UpdatePaymentPolicyDto,
  ) {
    const existing = await this.prisma.paymentPolicy.findUnique({
      where: { verificationLevel: level },
    });
    if (!existing) {
      throw new NotFoundException(`Policy not found for level ${level}`);
    }

    const minPayment = dto.minPayment
      ? Money.of(dto.minPayment)
      : Money.of(existing.minPayment);
    const maxPayment = dto.maxPayment
      ? Money.of(dto.maxPayment)
      : Money.of(existing.maxPayment);
    const dailyLimit = dto.dailyLimit
      ? Money.of(dto.dailyLimit)
      : Money.of(existing.dailyLimit);

    if (
      !minPayment.isPositive() ||
      maxPayment.lt(minPayment) ||
      dailyLimit.lt(maxPayment)
    ) {
      throw new BadRequestException(
        'Policy limits must satisfy 0 < minPayment <= maxPayment <= dailyLimit',
      );
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.paymentPolicy.update({
        where: { verificationLevel: level },
        data: {
          minPayment: minPayment.toDecimal(),
          maxPayment: maxPayment.toDecimal(),
          dailyLimit: dailyLimit.toDecimal(),
          velocityLimit: dto.velocityLimit ?? existing.velocityLimit,
          velocityWindowSec: dto.velocityWindowSec ?? existing.velocityWindowSec,
          blockDurationSec: dto.blockDurationSec ?? existing.blockDurationSec,
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'PAYMENT_POLICY_UPDATED',
          entityType: 'PAYMENT_POLICY',
          entityReference: level,
          reason: 'Admin updated payment policy limits without redeployment',
          metadata: {
            dailyLimit: Money.of(saved.dailyLimit).toString(),
            minPayment: Money.of(saved.minPayment).toString(),
            maxPayment: Money.of(saved.maxPayment).toString(),
          },
        },
        tx,
      );

      return saved;
    });

    return {
      verificationLevel: updated.verificationLevel,
      dailyLimit: Money.of(updated.dailyLimit).toString(),
      minPayment: Money.of(updated.minPayment).toString(),
      maxPayment: Money.of(updated.maxPayment).toString(),
      velocityLimit: updated.velocityLimit,
      velocityWindowSec: updated.velocityWindowSec,
      blockDurationSec: updated.blockDurationSec,
    };
  }
}
