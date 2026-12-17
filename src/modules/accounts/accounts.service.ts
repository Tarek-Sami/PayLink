import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountStatus,
  TopUpMethod,
  UserRole,
  VerificationLevel,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  BlockAccountDto,
  TopUpWalletDto,
  UnblockAccountDto,
  UpgradeVerificationDto,
} from './dto/accounts.dto';
import { WalletService } from './wallet.service';

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly walletService: WalletService,
  ) {}

  async getProfile(userId: bigint) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { policy: true, wallet: true },
    });
    if (!user) {
      throw new NotFoundException('Account not found');
    }

    return {
      id: user.id.toString(),
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      verificationLevel: user.verificationLevel,
      accountStatus: user.accountStatus,
      blockedUntil: user.blockedUntil,
      blockReason: user.blockReason,
      createdAt: user.createdAt,
      policy: {
        dailyLimit: Money.of(user.policy.dailyLimit).toString(),
        minPayment: Money.of(user.policy.minPayment).toString(),
        maxPayment: Money.of(user.policy.maxPayment).toString(),
        velocityLimit: user.policy.velocityLimit,
        velocityWindowSec: user.policy.velocityWindowSec,
      },
      walletId: user.wallet?.id.toString() ?? null,
    };
  }

  async upgradeVerification(userId: bigint, dto: UpgradeVerificationDto) {
    if (dto.verificationLevel !== VerificationLevel.VERIFIED) {
      throw new BadRequestException('Can only upgrade to VERIFIED level');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Account not found');
    }
    if (user.verificationLevel === VerificationLevel.VERIFIED) {
      throw new ConflictException('Account is already VERIFIED');
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.user.update({
        where: { id: userId },
        data: { verificationLevel: VerificationLevel.VERIFIED },
      });

      await this.auditService.record(
        {
          actorUserId: userId,
          action: 'VERIFICATION_UPGRADED',
          entityType: 'USER',
          entityReference: userId.toString(),
          reason: 'Customer upgraded from BASIC to VERIFIED verification level',
          metadata: {
            previousLevel: user.verificationLevel,
            newLevel: VerificationLevel.VERIFIED,
          },
        },
        tx,
      );

      return saved;
    });

    return {
      id: updated.id.toString(),
      verificationLevel: updated.verificationLevel,
    };
  }

  async blockAccount(
    targetUserId: bigint,
    actorUserId: bigint,
    dto: BlockAccountDto,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });
    if (!user) {
      throw new NotFoundException('Target account not found');
    }

    const blockedUntil = dto.durationMinutes
      ? new Date(Date.now() + dto.durationMinutes * 60_000)
      : null;

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.user.update({
        where: { id: targetUserId },
        data: {
          accountStatus: AccountStatus.BLOCKED,
          blockedUntil,
          blockReason: dto.reason.trim(),
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'ACCOUNT_BLOCKED',
          entityType: 'USER',
          entityReference: targetUserId.toString(),
          reason: dto.reason.trim(),
          metadata: { blockedUntil: blockedUntil?.toISOString() ?? null },
        },
        tx,
      );

      return saved;
    });

    return {
      id: updated.id.toString(),
      accountStatus: updated.accountStatus,
      blockedUntil: updated.blockedUntil,
      blockReason: updated.blockReason,
    };
  }

  async unblockAccount(
    targetUserId: bigint,
    actorUserId: bigint,
    dto: UnblockAccountDto,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });
    if (!user) {
      throw new NotFoundException('Target account not found');
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.user.update({
        where: { id: targetUserId },
        data: {
          accountStatus: AccountStatus.ACTIVE,
          blockedUntil: null,
          blockReason: null,
        },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'ACCOUNT_UNBLOCKED',
          entityType: 'USER',
          entityReference: targetUserId.toString(),
          reason: dto.reason.trim(),
        },
        tx,
      );

      return saved;
    });

    return {
      id: updated.id.toString(),
      accountStatus: updated.accountStatus,
    };
  }

  async topUpWallet(
    actorUserId: bigint,
    actorRole: UserRole,
    dto: TopUpWalletDto,
  ) {
    const amount = Money.of(dto.amount);
    if (!amount.isPositive()) {
      throw new BadRequestException('Top-up amount must be positive');
    }

    let recipientUserId = actorUserId;
    if (dto.method === TopUpMethod.AGENT_CASH) {
      if (actorRole !== UserRole.AGENT && actorRole !== UserRole.ADMIN) {
        throw new ForbiddenException(
          'Only agents can perform cash top-ups for customers',
        );
      }
      if (!dto.targetUserId) {
        throw new BadRequestException(
          'targetUserId is required for AGENT_CASH top-ups',
        );
      }
      recipientUserId = BigInt(dto.targetUserId);
    } else if (dto.targetUserId && BigInt(dto.targetUserId) !== actorUserId) {
      throw new ForbiddenException(
        'Card top-ups can only be performed on your own wallet',
      );
    }

    const wallet = await this.prisma.wallet.findUnique({
      where: { userId: recipientUserId },
    });
    if (!wallet) {
      throw new NotFoundException('Recipient wallet not found');
    }

    const externalReference =
      dto.externalReference?.trim() || `TOPUP-${randomUUID()}`;

    const balance = await this.walletService.topUp({
      walletId: wallet.id,
      initiatedById: actorUserId,
      method: dto.method,
      amount,
      externalReference,
    });

    return {
      walletId: balance.walletId.toString(),
      currency: balance.currency,
      availableBalance: balance.availableBalance.toString(),
      heldBalance: balance.heldBalance.toString(),
      externalReference,
    };
  }

  async getSerializedLedger(userId: bigint) {
    const entries = await this.walletService.getLedgerHistory(userId);
    return entries.map((entry) => ({
      id: entry.id.toString(),
      walletId: entry.walletId.toString(),
      paymentId: entry.paymentId?.toString() ?? null,
      topupId: entry.topupId?.toString() ?? null,
      refundId: entry.refundId?.toString() ?? null,
      entryType: entry.entryType,
      balanceType: entry.balanceType,
      amount: Money.of(entry.amount).toString(),
      balanceAfter: Money.of(entry.balanceAfter).toString(),
      reference: entry.reference,
      createdAt: entry.createdAt,
    }));
  }
}
