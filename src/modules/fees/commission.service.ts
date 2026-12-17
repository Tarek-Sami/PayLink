import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Commission,
  CommissionStatus,
  Payment,
  PaymentStatus,
  Prisma,
} from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WalletService } from '../accounts/wallet.service';

const AGENT_COMMISSION_RATE = new Prisma.Decimal('0.4000');

@Injectable()
export class CommissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
  ) {}

  calculateAgentCommission(fee: Money): Money {
    if (!fee.isPositive()) {
      return Money.zero();
    }
    return fee.multiply(AGENT_COMMISSION_RATE);
  }

  async awardCommission(
    input: { paymentId: bigint; actorUserId?: bigint; payment?: Payment },
    tx?: Prisma.TransactionClient,
  ): Promise<Commission | null> {
    if (
      input.payment &&
      (input.payment.status !== PaymentStatus.COMPLETED || !input.payment.agentId)
    ) {
      return null;
    }

    const run = async (db: Prisma.TransactionClient): Promise<Commission | null> => {
      const payment =
        input.payment ??
        (await db.payment.findUnique({
          where: { id: input.paymentId },
        }));
      if (!payment) {
        throw new NotFoundException('Payment not found');
      }
      if (payment.status !== PaymentStatus.COMPLETED || !payment.agentId) {
        return null;
      }

      const commissionAmount = this.calculateAgentCommission(
        Money.of(payment.fee),
      );
      if (!commissionAmount.isPositive()) {
        return null;
      }

      const existing = await db.commission.findUnique({
        where: { paymentId: payment.id },
      });
      if (existing) {
        return existing;
      }

      const agentWallet = await db.wallet.findUnique({
        where: { userId: payment.agentId },
      });
      if (!agentWallet) {
        throw new NotFoundException('Agent wallet not found');
      }

      try {
        const commission = await db.commission.create({
          data: {
            paymentId: payment.id,
            agentId: payment.agentId,
            commissionRate: AGENT_COMMISSION_RATE,
            amount: commissionAmount.toDecimal(),
            status: CommissionStatus.CREDITED,
          },
        });

        await this.walletService.creditCommission(
          {
            agentWalletId: agentWallet.id,
            paymentId: payment.id,
            amount: commissionAmount,
            actorUserId: input.actorUserId ?? payment.agentId,
          },
          db,
        );

        return commission;
      } catch (error: unknown) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          return db.commission.findUnique({ where: { paymentId: payment.id } });
        }
        throw error;
      }
    };

    if (tx) {
      return run(tx);
    }
    return this.prisma.runInTransaction(run);
  }
}
