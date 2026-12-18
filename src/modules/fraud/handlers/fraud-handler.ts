import {
  AccountStatus,
  PaymentPolicy,
  PaymentStatus,
  Prisma,
  User,
  VerificationLevel,
} from '../../../../generated/prisma';
import { AuditService } from '../../../common/audit/audit.service';
import { Money } from '../../../common/money/money';
import { PrismaService } from '../../../common/prisma/prisma.service';

export interface FraudCheckContext {
  userId: bigint;
  amount: Money;
  now: Date;
  user?: User & { policy: PaymentPolicy };
  recentAttempts?: number;
  spentToday?: Money;
}

interface PreloadedFraudRow {
  id: bigint;
  accountStatus: AccountStatus;
  blockedUntil: Date | null;
  blockReason: string | null;
  verificationLevel: VerificationLevel;
  dailyLimit: Prisma.Decimal;
  minPayment: Prisma.Decimal;
  maxPayment: Prisma.Decimal;
  velocityLimit: number;
  velocityWindowSec: number;
  blockDurationSec: number;
  recentAttempts: bigint;
  spentToday: string;
}

export interface FraudCheckResult {
  allowed: boolean;
  reason?: string;
  code?: 'ACCOUNT_BLOCKED' | 'VELOCITY_EXCEEDED' | 'SINGLE_LIMIT_EXCEEDED' | 'DAILY_LIMIT_EXCEEDED';
}

export interface FraudHandler {
  setNext(handler: FraudHandler): FraudHandler;
  handle(context: FraudCheckContext): Promise<FraudCheckResult>;
}

export abstract class BaseFraudHandler implements FraudHandler {
  private nextHandler: FraudHandler | null = null;

  setNext(handler: FraudHandler): FraudHandler {
    this.nextHandler = handler;
    return handler;
  }

  async handle(context: FraudCheckContext): Promise<FraudCheckResult> {
    const decision = await this.check(context);
    if (!decision.allowed) {
      return decision;
    }
    if (this.nextHandler) {
      return this.nextHandler.handle(context);
    }
    return { allowed: true };
  }

  protected abstract check(
    context: FraudCheckContext,
  ): Promise<FraudCheckResult>;
}

export class AccountBlockedHandler extends BaseFraudHandler {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  protected async check(context: FraudCheckContext): Promise<FraudCheckResult> {
    let user = context.user;
    if (!user && typeof (this.prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
      const startOfDay = new Date(context.now);
      startOfDay.setUTCHours(0, 0, 0, 0);

      const rows = await this.prisma.$queryRaw<PreloadedFraudRow[]>`
        SELECT
          u.id,
          u.account_status AS "accountStatus",
          u.blocked_until AS "blockedUntil",
          u.block_reason AS "blockReason",
          u.verification_level AS "verificationLevel",
          pp.daily_limit AS "dailyLimit",
          pp.min_payment AS "minPayment",
          pp.max_payment AS "maxPayment",
          pp.velocity_limit AS "velocityLimit",
          pp.velocity_window_sec AS "velocityWindowSec",
          pp.block_duration_sec AS "blockDurationSec",
          agg."recentAttempts",
          agg."spentToday"
        FROM users u
        JOIN payment_policies pp ON pp.verification_level = u.verification_level
        CROSS JOIN LATERAL (
          SELECT
            COUNT(p.id) FILTER (
              WHERE p.created_at >= (${context.now}::timestamp - (pp.velocity_window_sec * INTERVAL '1 second'))
            ) AS "recentAttempts",
            COALESCE(
              SUM(p.amount) FILTER (
                WHERE p.created_at >= ${startOfDay}::timestamp
                  AND p.status IN ('INITIATED', 'FUNDS_HELD', 'SENT_TO_BILLER', 'UNKNOWN', 'COMPLETED')
              ),
              0
            )::text AS "spentToday"
          FROM payments p
          WHERE p.user_id = u.id
            AND p.created_at >= LEAST(
              ${startOfDay}::timestamp,
              ${context.now}::timestamp - (pp.velocity_window_sec * INTERVAL '1 second')
            )
        ) agg
        WHERE u.id = ${context.userId}
      `;

      const row = rows[0];
      if (row) {
        user = {
          id: row.id,
          accountStatus: row.accountStatus,
          blockedUntil: row.blockedUntil,
          blockReason: row.blockReason,
          verificationLevel: row.verificationLevel,
          policy: {
            verificationLevel: row.verificationLevel,
            dailyLimit: row.dailyLimit,
            minPayment: row.minPayment,
            maxPayment: row.maxPayment,
            velocityLimit: row.velocityLimit,
            velocityWindowSec: row.velocityWindowSec,
            blockDurationSec: row.blockDurationSec,
          },
        } as unknown as User & { policy: PaymentPolicy };
        context.recentAttempts = Number(row.recentAttempts ?? 0n);
        context.spentToday = Money.of(row.spentToday ?? '0.00');
      }
    }

    if (!user) {
      user =
        (await this.prisma.user.findUnique({
          where: { id: context.userId },
          include: { policy: true },
        })) ?? undefined;
    }

    if (!user) {
      return {
        allowed: false,
        code: 'ACCOUNT_BLOCKED',
        reason: 'Account not found',
      };
    }

    context.user = user;

    if (user.accountStatus === AccountStatus.BLOCKED) {
      if (!user.blockedUntil || user.blockedUntil.getTime() > context.now.getTime()) {
        return {
          allowed: false,
          code: 'ACCOUNT_BLOCKED',
          reason: user.blockReason ?? 'Account is blocked',
        };
      }
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          accountStatus: AccountStatus.ACTIVE,
          blockedUntil: null,
          blockReason: null,
        },
      });
      user.accountStatus = AccountStatus.ACTIVE;
      user.blockedUntil = null;
    }

    return { allowed: true };
  }
}

export class VelocityCheckHandler extends BaseFraudHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {
    super();
  }

  protected async check(context: FraudCheckContext): Promise<FraudCheckResult> {
    const user = context.user!;
    const policy = user.policy;
    const windowStart = new Date(
      context.now.getTime() - policy.velocityWindowSec * 1000,
    );
    const startOfDay = new Date(context.now);
    startOfDay.setUTCHours(0, 0, 0, 0);

    let recentAttempts: number;
    if (context.recentAttempts !== undefined) {
      recentAttempts = context.recentAttempts;
    } else if (typeof this.prisma.$queryRaw === 'function') {
      const lowerBound =
        windowStart.getTime() < startOfDay.getTime() ? windowStart : startOfDay;
      const rows = await this.prisma.$queryRaw<
        Array<{ recent_attempts: bigint; spent_today: string }>
      >`
        SELECT
          COUNT(*) FILTER (WHERE created_at >= ${windowStart}) AS recent_attempts,
          COALESCE(
            SUM(amount) FILTER (
              WHERE created_at >= ${startOfDay}
                AND status IN ('INITIATED', 'FUNDS_HELD', 'SENT_TO_BILLER', 'UNKNOWN', 'COMPLETED')
            ),
            0
          )::text AS spent_today
        FROM payments
        WHERE user_id = ${context.userId}
          AND created_at >= ${lowerBound}
      `;
      recentAttempts = Number(rows[0]?.recent_attempts ?? 0n);
      context.spentToday = Money.of(rows[0]?.spent_today ?? '0.00');
    } else {
      recentAttempts = await this.prisma.payment.count({
        where: {
          userId: context.userId,
          createdAt: { gte: windowStart },
        },
      });
    }

    if (recentAttempts >= policy.velocityLimit) {
      const blockedUntil = new Date(
        context.now.getTime() + policy.blockDurationSec * 1000,
      );
      const reason = `Exceeded ${policy.velocityLimit} payment attempts within ${policy.velocityWindowSec} seconds; account blocked for ${Math.round(policy.blockDurationSec / 60)} minutes`;

      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          accountStatus: AccountStatus.BLOCKED,
          blockedUntil,
          blockReason: reason,
        },
      });

      await this.auditService.record({
        actorUserId: user.id,
        action: 'FRAUD_VELOCITY_BLOCK',
        entityType: 'USER',
        entityReference: user.id.toString(),
        reason,
        metadata: {
          recentAttempts,
          velocityLimit: policy.velocityLimit,
          blockedUntil: blockedUntil.toISOString(),
        },
      });

      return {
        allowed: false,
        code: 'VELOCITY_EXCEEDED',
        reason,
      };
    }

    return { allowed: true };
  }
}

export class PaymentLimitsHandler extends BaseFraudHandler {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  protected async check(context: FraudCheckContext): Promise<FraudCheckResult> {
    const policy = context.user!.policy;
    const minPayment = Money.of(policy.minPayment);
    const maxPayment = Money.of(policy.maxPayment);
    const dailyLimit = Money.of(policy.dailyLimit);

    if (context.amount.lt(minPayment) || context.amount.gt(maxPayment)) {
      return {
        allowed: false,
        code: 'SINGLE_LIMIT_EXCEEDED',
        reason: `Payment amount ${context.amount.toString()} exceeds policy single-payment limits (${minPayment.toString()}–${maxPayment.toString()} EGP)`,
      };
    }

    let spentToday = context.spentToday;
    if (!spentToday) {
      const startOfDay = new Date(context.now);
      startOfDay.setUTCHours(0, 0, 0, 0);

      const aggregate = await this.prisma.payment.aggregate({
        where: {
          userId: context.userId,
          createdAt: { gte: startOfDay },
          status: {
            in: [
              PaymentStatus.INITIATED,
              PaymentStatus.FUNDS_HELD,
              PaymentStatus.SENT_TO_BILLER,
              PaymentStatus.UNKNOWN,
              PaymentStatus.COMPLETED,
            ],
          },
        },
        _sum: { amount: true },
      });

      spentToday = aggregate._sum.amount
        ? Money.of(aggregate._sum.amount)
        : Money.zero();
    }
    const projectedDailyTotal = spentToday.add(context.amount);

    if (projectedDailyTotal.gt(dailyLimit)) {
      return {
        allowed: false,
        code: 'DAILY_LIMIT_EXCEEDED',
        reason: `Daily payment limit (${dailyLimit.toString()} EGP) exceeded; remaining daily limit is ${dailyLimit.subtract(spentToday).toString()} EGP`,
      };
    }

    return { allowed: true };
  }
}
