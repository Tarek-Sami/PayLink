import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BalanceType,
  HoldStatus,
  LedgerEntryType,
  Prisma,
  TopUpMethod,
  TopUpStatus,
  WalletStatus,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';

export class InsufficientWalletBalanceException extends BadRequestException {
  constructor(available: string, required: string) {
    super(
      `Insufficient wallet balance: available ${available} EGP, required ${required} EGP`,
    );
  }
}

interface LockedWalletRow {
  id: bigint;
  user_id: bigint;
  currency: string;
  status: WalletStatus;
  available_balance: Prisma.Decimal.Value;
  held_balance: Prisma.Decimal.Value;
}

export interface WalletBalanceResult {
  walletId: bigint;
  currency: string;
  status: WalletStatus;
  availableBalance: Money;
  heldBalance: Money;
}

@Injectable()
export class WalletService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async getWalletSummary(userId: bigint) {
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) {
      throw new NotFoundException('Wallet not found for user');
    }
    return {
      walletId: wallet.id.toString(),
      currency: wallet.currency,
      status: wallet.status,
      availableBalance: Money.of(wallet.availableBalance).toString(),
      heldBalance: Money.of(wallet.heldBalance).toString(),
    };
  }

  async getLedgerHistory(userId: bigint) {
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) {
      throw new NotFoundException('Wallet not found for user');
    }
    return this.prisma.ledgerEntry.findMany({
      where: { walletId: wallet.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async topUp(
    input: {
      walletId: bigint;
      initiatedById: bigint;
      method: TopUpMethod;
      amount: Money;
      externalReference: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Top-up amount must be positive');
    }

    return this.runInTx(tx, async (db) => {
      const wallet = await this.lockWalletOrThrow(db, input.walletId);
      const nextAvailable = Money.of(wallet.available_balance).add(
        input.amount,
      );
      const held = Money.of(wallet.held_balance);

      const topUp = await db.walletTopUp.create({
        data: {
          walletId: wallet.id,
          initiatedById: input.initiatedById,
          method: input.method,
          amount: input.amount.toDecimal(),
          status: TopUpStatus.COMPLETED,
          externalReference: input.externalReference,
        },
      });

      await this.updateWalletBalances(db, wallet.id, nextAvailable, held);

      await this.postLedgerEntry(db, {
        walletId: wallet.id,
        topupId: topUp.id,
        entryType: LedgerEntryType.TOPUP_CREDIT,
        balanceType: BalanceType.AVAILABLE,
        amount: input.amount,
        balanceAfter: nextAvailable,
        reference: `TOPUP:${topUp.id.toString()}:CREDIT:AVAILABLE`,
      });

      await this.auditService.record(
        {
          actorUserId: input.initiatedById,
          action: 'WALLET_TOPUP',
          entityType: 'WALLET',
          entityReference: wallet.id.toString(),
          reason: `Wallet top-up via ${input.method}`,
          metadata: {
            topupId: topUp.id.toString(),
            amount: input.amount.toString(),
            externalReference: input.externalReference,
          },
        },
        db,
      );

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: nextAvailable,
        heldBalance: held,
      };
    });
  }

  async holdFunds(
    input: {
      walletId?: bigint;
      userId?: bigint;
      paymentId: bigint;
      amount: Money;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Hold amount must be positive');
    }
    if (input.walletId === undefined && input.userId === undefined) {
      throw new BadRequestException('walletId or userId is required for holdFunds');
    }

    return this.runInTx(tx, async (db) => {
      const wallet =
        input.walletId !== undefined
          ? await this.lockWalletOrThrow(db, input.walletId)
          : await this.lockWalletByUserIdOrThrow(db, input.userId!);
      const available = Money.of(wallet.available_balance);
      const held = Money.of(wallet.held_balance);

      if (available.lt(input.amount)) {
        throw new InsufficientWalletBalanceException(
          available.toString(),
          input.amount.toString(),
        );
      }

      const nextAvailable = available.subtract(input.amount);
      const nextHeld = held.add(input.amount);

      await Promise.all([
        db.paymentHold.create({
          data: {
            paymentId: input.paymentId,
            walletId: wallet.id,
            amount: input.amount.toDecimal(),
            status: HoldStatus.HELD,
          },
        }),
        this.updateWalletBalances(db, wallet.id, nextAvailable, nextHeld),
        this.postLedgerEntry(db, {
          walletId: wallet.id,
          paymentId: input.paymentId,
          entryType: LedgerEntryType.HOLD_RESERVE,
          balanceType: BalanceType.AVAILABLE,
          amount: input.amount.negate(),
          balanceAfter: nextAvailable,
          reference: `PAY:${input.paymentId.toString()}:HOLD_RESERVE:AVAILABLE`,
        }),
        this.postLedgerEntry(db, {
          walletId: wallet.id,
          paymentId: input.paymentId,
          entryType: LedgerEntryType.HOLD_RESERVE,
          balanceType: BalanceType.HELD,
          amount: input.amount,
          balanceAfter: nextHeld,
          reference: `PAY:${input.paymentId.toString()}:HOLD_RESERVE:HELD`,
        }),
        this.auditService.record(
          {
            actorUserId: input.actorUserId ?? wallet.user_id,
            action: 'FUNDS_HELD',
            entityType: 'PAYMENT',
            entityReference: input.paymentId.toString(),
            reason: 'Reserve funds prior to calling biller',
            metadata: {
              walletId: wallet.id.toString(),
              amount: input.amount.toString(),
            },
          },
          db,
        ),
      ]);

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: nextAvailable,
        heldBalance: nextHeld,
      };
    });
  }

  async captureHold(
    input: {
      paymentId: bigint;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    return this.runInTx(tx, async (db) => {
      const hold = await db.paymentHold.findUnique({
        where: { paymentId: input.paymentId },
      });
      if (!hold) {
        throw new NotFoundException('Payment hold not found');
      }
      if (hold.status !== HoldStatus.HELD) {
        throw new ConflictException(
          `Cannot capture hold in status ${hold.status}`,
        );
      }

      const wallet = await this.lockWalletOrThrow(db, hold.walletId);
      const amount = Money.of(hold.amount);
      const available = Money.of(wallet.available_balance);
      const nextHeld = Money.of(wallet.held_balance).subtract(amount);
      if (nextHeld.isNegative()) {
        throw new ConflictException('Held balance invariant violation');
      }

      await Promise.all([
        db.paymentHold.update({
          where: { id: hold.id },
          data: { status: HoldStatus.CAPTURED },
        }),
        this.updateWalletBalances(db, wallet.id, available, nextHeld),
        this.postLedgerEntry(db, {
          walletId: wallet.id,
          paymentId: input.paymentId,
          entryType: LedgerEntryType.CHARGE_CAPTURE,
          balanceType: BalanceType.HELD,
          amount: amount.negate(),
          balanceAfter: nextHeld,
          reference: `PAY:${input.paymentId.toString()}:CHARGE_CAPTURE:HELD`,
        }),
        this.auditService.record(
          {
            actorUserId: input.actorUserId ?? wallet.user_id,
            action: 'HOLD_CAPTURED',
            entityType: 'PAYMENT',
            entityReference: input.paymentId.toString(),
            reason: 'Finalize charge on completed payment',
            metadata: {
              walletId: wallet.id.toString(),
              amount: amount.toString(),
            },
          },
          db,
        ),
      ]);

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: available,
        heldBalance: nextHeld,
      };
    });
  }

  async releaseHold(
    input: {
      paymentId: bigint;
      actorUserId?: bigint;
      reason?: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    return this.runInTx(tx, async (db) => {
      const hold = await db.paymentHold.findUnique({
        where: { paymentId: input.paymentId },
      });
      if (!hold) {
        throw new NotFoundException('Payment hold not found');
      }
      if (hold.status !== HoldStatus.HELD) {
        throw new ConflictException(
          `Cannot release hold in status ${hold.status}`,
        );
      }

      const wallet = await this.lockWalletOrThrow(db, hold.walletId);
      const amount = Money.of(hold.amount);
      const nextAvailable = Money.of(wallet.available_balance).add(amount);
      const nextHeld = Money.of(wallet.held_balance).subtract(amount);
      if (nextHeld.isNegative()) {
        throw new ConflictException('Held balance invariant violation');
      }

      await db.paymentHold.update({
        where: { id: hold.id },
        data: { status: HoldStatus.RELEASED, releasedAt: new Date() },
      });

      await this.updateWalletBalances(db, wallet.id, nextAvailable, nextHeld);

      await this.postLedgerEntry(db, {
        walletId: wallet.id,
        paymentId: input.paymentId,
        entryType: LedgerEntryType.HOLD_RELEASE,
        balanceType: BalanceType.HELD,
        amount: amount.negate(),
        balanceAfter: nextHeld,
        reference: `PAY:${input.paymentId.toString()}:HOLD_RELEASE:HELD`,
      });

      await this.postLedgerEntry(db, {
        walletId: wallet.id,
        paymentId: input.paymentId,
        entryType: LedgerEntryType.HOLD_RELEASE,
        balanceType: BalanceType.AVAILABLE,
        amount,
        balanceAfter: nextAvailable,
        reference: `PAY:${input.paymentId.toString()}:HOLD_RELEASE:AVAILABLE`,
      });

      await this.auditService.record(
        {
          actorUserId: input.actorUserId ?? wallet.user_id,
          action: 'HOLD_RELEASED',
          entityType: 'PAYMENT',
          entityReference: input.paymentId.toString(),
          reason: input.reason ?? 'Release held funds on failed payment',
          metadata: {
            walletId: wallet.id.toString(),
            amount: amount.toString(),
          },
        },
        db,
      );

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: nextAvailable,
        heldBalance: nextHeld,
      };
    });
  }

  async creditRefund(
    input: {
      walletId: bigint;
      refundId: bigint;
      paymentId: bigint;
      amount: Money;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Refund amount must be positive');
    }

    return this.runInTx(tx, async (db) => {
      const wallet = await this.lockWalletOrThrow(db, input.walletId);
      const nextAvailable = Money.of(wallet.available_balance).add(
        input.amount,
      );
      const held = Money.of(wallet.held_balance);

      await this.updateWalletBalances(db, wallet.id, nextAvailable, held);

      await this.postLedgerEntry(db, {
        walletId: wallet.id,
        paymentId: input.paymentId,
        refundId: input.refundId,
        entryType: LedgerEntryType.REFUND_CREDIT,
        balanceType: BalanceType.AVAILABLE,
        amount: input.amount,
        balanceAfter: nextAvailable,
        reference: `REFUND:${input.refundId.toString()}:CREDIT:AVAILABLE`,
      });

      await this.auditService.record(
        {
          actorUserId: input.actorUserId ?? wallet.user_id,
          action: 'REFUND_CREDITED',
          entityType: 'REFUND',
          entityReference: input.refundId.toString(),
          reason: 'Approved refund credited to customer wallet',
          metadata: {
            paymentId: input.paymentId.toString(),
            walletId: wallet.id.toString(),
            amount: input.amount.toString(),
          },
        },
        db,
      );

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: nextAvailable,
        heldBalance: held,
      };
    });
  }

  async creditCommission(
    input: {
      agentWalletId: bigint;
      paymentId: bigint;
      amount: Money;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Commission amount must be positive');
    }

    return this.runInTx(tx, async (db) => {
      const wallet = await this.lockWalletOrThrow(db, input.agentWalletId);
      const nextAvailable = Money.of(wallet.available_balance).add(
        input.amount,
      );
      const held = Money.of(wallet.held_balance);

      await this.updateWalletBalances(db, wallet.id, nextAvailable, held);

      await this.postLedgerEntry(db, {
        walletId: wallet.id,
        paymentId: input.paymentId,
        entryType: LedgerEntryType.COMMISSION_CREDIT,
        balanceType: BalanceType.AVAILABLE,
        amount: input.amount,
        balanceAfter: nextAvailable,
        reference: `PAY:${input.paymentId.toString()}:COMMISSION_CREDIT:AVAILABLE`,
      });

      await this.auditService.record(
        {
          actorUserId: input.actorUserId ?? wallet.user_id,
          action: 'COMMISSION_CREDITED',
          entityType: 'PAYMENT',
          entityReference: input.paymentId.toString(),
          reason: 'Agent commission credited on completed payment',
          metadata: {
            agentWalletId: wallet.id.toString(),
            amount: input.amount.toString(),
          },
        },
        db,
      );

      return {
        walletId: wallet.id,
        currency: wallet.currency,
        status: wallet.status,
        availableBalance: nextAvailable,
        heldBalance: held,
      };
    });
  }

  async holdFundsAtomicForUser(
    input: {
      userId: bigint;
      paymentId: bigint;
      amount: Money;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    if (!input.amount.isPositive()) {
      throw new BadRequestException('Hold amount must be positive');
    }

    const amtStr = input.amount.toString();
    const negAmtStr = input.amount.negate().toString();
    const paymentIdStr = input.paymentId.toString();
    const refAvail = `PAY:${paymentIdStr}:HOLD_RESERVE:AVAILABLE`;
    const refHeld = `PAY:${paymentIdStr}:HOLD_RESERVE:HELD`;
    const actorId = input.actorUserId ?? input.userId;

    return this.runInTx(tx, async (db) => {
      const rows = await db.$queryRaw<
        Array<{
          id: bigint;
          user_id: bigint;
          currency: string;
          status: WalletStatus;
          next_available: Prisma.Decimal;
          next_held: Prisma.Decimal;
        }>
      >`
        WITH locked_wallet AS (
          SELECT id, user_id, currency, status, available_balance, held_balance
          FROM wallets
          WHERE user_id = ${input.userId}
          FOR UPDATE
        ),
        updated_wallet AS (
          UPDATE wallets w
          SET available_balance = lw.available_balance - CAST(${amtStr} AS DECIMAL(18,2)),
              held_balance = lw.held_balance + CAST(${amtStr} AS DECIMAL(18,2)),
              version = w.version + 1,
              updated_at = NOW()
          FROM locked_wallet lw
          WHERE w.id = lw.id
            AND lw.status = 'ACTIVE'::"WalletStatus"
            AND lw.available_balance >= CAST(${amtStr} AS DECIMAL(18,2))
          RETURNING w.id, lw.user_id, lw.currency, lw.status, w.available_balance AS next_available, w.held_balance AS next_held
        ),
        ins_hold AS (
          INSERT INTO payment_holds (payment_id, wallet_id, amount, status)
          SELECT ${input.paymentId}, uw.id, CAST(${amtStr} AS DECIMAL(18,2)), 'HELD'::"HoldStatus"
          FROM updated_wallet uw
        ),
        ins_ledger AS (
          INSERT INTO ledger_entries (wallet_id, payment_id, entry_type, balance_type, amount, balance_after, reference)
          SELECT uw.id, ${input.paymentId}, 'HOLD_RESERVE'::"LedgerEntryType", v.balance_type::"BalanceType", v.delta, v.balance_after, v.ref
          FROM updated_wallet uw
          CROSS JOIN LATERAL (
            VALUES
              ('AVAILABLE', CAST(${negAmtStr} AS DECIMAL(18,2)), uw.next_available, ${refAvail}),
              ('HELD',      CAST(${amtStr} AS DECIMAL(18,2)),    uw.next_held,      ${refHeld})
          ) AS v(balance_type, delta, balance_after, ref)
        ),
        ins_audit AS (
          INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_reference, reason, metadata)
          SELECT ${actorId}, 'FUNDS_HELD', 'PAYMENT', ${paymentIdStr}, 'Reserve funds prior to calling biller',
                 jsonb_build_object('walletId', uw.id::text, 'amount', ${amtStr}::text)
          FROM updated_wallet uw
        )
        SELECT id, user_id, currency, status, next_available, next_held FROM updated_wallet
      `;

      const updated = rows[0];
      if (!updated) {
        const wallet = await this.lockWalletByUserIdOrThrow(db, input.userId);
        throw new InsufficientWalletBalanceException(
          Money.of(wallet.available_balance).toString(),
          amtStr,
        );
      }

      return {
        walletId: updated.id,
        currency: updated.currency,
        status: updated.status,
        availableBalance: Money.of(updated.next_available),
        heldBalance: Money.of(updated.next_held),
      };
    });
  }

  async captureHoldAtomic(
    input: {
      paymentId: bigint;
      actorUserId?: bigint;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<WalletBalanceResult> {
    const paymentIdStr = input.paymentId.toString();
    const refCapture = `PAY:${paymentIdStr}:CHARGE_CAPTURE:HELD`;

    return this.runInTx(tx, async (db) => {
      const rows = await db.$queryRaw<
        Array<{
          id: bigint;
          user_id: bigint;
          currency: string;
          status: WalletStatus;
          available_balance: Prisma.Decimal;
          next_held: Prisma.Decimal;
        }>
      >`
        WITH target_hold AS (
          SELECT id, payment_id, wallet_id, amount, status
          FROM payment_holds
          WHERE payment_id = ${input.paymentId}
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
          RETURNING w.id, lw.user_id, lw.currency, lw.status, w.available_balance, w.held_balance AS next_held, lw.hold_id, lw.hold_amount
        ),
        upd_hold AS (
          UPDATE payment_holds ph
          SET status = 'CAPTURED'::"HoldStatus"
          FROM updated_wallet uw
          WHERE ph.id = uw.hold_id
        ),
        ins_ledger AS (
          INSERT INTO ledger_entries (wallet_id, payment_id, entry_type, balance_type, amount, balance_after, reference)
          SELECT uw.id, ${input.paymentId}, 'CHARGE_CAPTURE'::"LedgerEntryType", 'HELD'::"BalanceType", -(uw.hold_amount), uw.next_held, ${refCapture}
          FROM updated_wallet uw
        ),
        ins_audit AS (
          INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_reference, reason, metadata)
          SELECT COALESCE(${input.actorUserId ?? null}, uw.user_id), 'HOLD_CAPTURED', 'PAYMENT', ${paymentIdStr}, 'Finalize charge on completed payment',
                 jsonb_build_object('walletId', uw.id::text, 'amount', to_char(uw.hold_amount, 'FM999999999999990.00'))
          FROM updated_wallet uw
        )
        SELECT id, user_id, currency, status, available_balance, next_held FROM updated_wallet
      `;

      const updated = rows[0];
      if (!updated) {
        const hold = await db.paymentHold.findUnique({
          where: { paymentId: input.paymentId },
        });
        if (!hold) {
          throw new NotFoundException('Payment hold not found');
        }
        if (hold.status !== HoldStatus.HELD) {
          throw new ConflictException(`Cannot capture hold in status ${hold.status}`);
        }
        await this.lockWalletOrThrow(db, hold.walletId);
        throw new ConflictException('Held balance invariant violation');
      }

      return {
        walletId: updated.id,
        currency: updated.currency,
        status: updated.status,
        availableBalance: Money.of(updated.available_balance),
        heldBalance: Money.of(updated.next_held),
      };
    });
  }

  private runInTx<T>(
    tx: Prisma.TransactionClient | undefined,
    fn: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (tx) {
      return fn(tx);
    }
    return this.prisma.runInTransaction(fn);
  }

  private async lockWalletOrThrow(
    db: Prisma.TransactionClient,
    walletId: bigint,
  ): Promise<LockedWalletRow> {
    const rows = await db.$queryRaw<LockedWalletRow[]>`
      SELECT id, user_id, currency, status, available_balance, held_balance
      FROM wallets
      WHERE id = ${walletId}
      FOR UPDATE
    `;
    const wallet = rows[0];
    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }
    if (wallet.status !== WalletStatus.ACTIVE) {
      throw new ConflictException(`Wallet is ${wallet.status}`);
    }
    return wallet;
  }

  private async lockWalletByUserIdOrThrow(
    db: Prisma.TransactionClient,
    userId: bigint,
  ): Promise<LockedWalletRow> {
    const rows = await db.$queryRaw<LockedWalletRow[]>`
      SELECT id, user_id, currency, status, available_balance, held_balance
      FROM wallets
      WHERE user_id = ${userId}
      FOR UPDATE
    `;
    const wallet = rows[0];
    if (!wallet) {
      throw new NotFoundException('Customer wallet not found');
    }
    if (wallet.status !== WalletStatus.ACTIVE) {
      throw new ConflictException(`Wallet is ${wallet.status}`);
    }
    return wallet;
  }

  private async updateWalletBalances(
    db: Prisma.TransactionClient,
    walletId: bigint,
    availableBalance: Money,
    heldBalance: Money,
  ): Promise<void> {
    await db.wallet.update({
      where: { id: walletId },
      data: {
        availableBalance: availableBalance.toDecimal(),
        heldBalance: heldBalance.toDecimal(),
        version: { increment: 1 },
      },
    });
  }

  private async postLedgerEntry(
    db: Prisma.TransactionClient,
    input: {
      walletId: bigint;
      paymentId?: bigint;
      topupId?: bigint;
      refundId?: bigint;
      entryType: LedgerEntryType;
      balanceType: BalanceType;
      amount: Money;
      balanceAfter: Money;
      reference: string;
    },
  ): Promise<void> {
    await db.ledgerEntry.create({
      data: {
        walletId: input.walletId,
        paymentId: input.paymentId ?? null,
        topupId: input.topupId ?? null,
        refundId: input.refundId ?? null,
        entryType: input.entryType,
        balanceType: input.balanceType,
        amount: input.amount.toDecimal(),
        balanceAfter: input.balanceAfter.toDecimal(),
        reference: input.reference,
      },
    });
  }
}
