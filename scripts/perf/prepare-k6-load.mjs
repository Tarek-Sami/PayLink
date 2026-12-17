import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  AccountStatus,
  BalanceType,
  LedgerEntryType,
  Prisma,
  PrismaClient,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../../generated/prisma/index.js';

const USER_COUNT = Number(process.env.K6_USER_COUNT ?? 1500);
const JWT_SECRET = process.env.JWT_SECRET ?? 'change_me_jwt_secret';
const OUT_FILE = process.env.K6_TOKENS_FILE ?? 'k6-tokens.json';

function base64Url(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signHs256Jwt(payload, secret) {
  const header = base64Url({ alg: 'HS256', typ: 'JWT' });
  const nowSec = Math.floor(Date.now() / 1000);
  const body = base64Url({ ...payload, iat: nowSec, exp: nowSec + 3600 });
  const sig = createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${sig}`;
}

async function main() {
  const prisma = new PrismaClient();
  await prisma.$connect();
  try {
    const service = await prisma.billerService.findFirst({
      where: { biller: { code: 'ELECTROCO' }, status: 'ACTIVE' },
    });
    if (!service) {
      throw new Error('ELECTROCO active service not found; run seed first');
    }

    const runPrefix = `k6_${Date.now()}`;
    const phoneBase = 190000000 + ((Date.now() % 9000) * 10000);

    const userRows = Array.from({ length: USER_COUNT }, (_, i) => ({
      fullName: `K6 User ${i}`,
      email: `${runPrefix}_${i}@paylink.k6`,
      phone: `0${phoneBase + i}`,
      passwordHash: 'k6-bench-no-bcrypt',
      role: UserRole.CUSTOMER,
      verificationLevel: VerificationLevel.VERIFIED,
      accountStatus: AccountStatus.ACTIVE,
    }));

    await prisma.user.createMany({ data: userRows });
    const createdUsers = await prisma.user.findMany({
      where: { email: { startsWith: `${runPrefix}_` } },
      select: { id: true, email: true, role: true },
    });

    await prisma.wallet.createMany({
      data: createdUsers.map((u) => ({
        userId: u.id,
        currency: 'EGP',
        availableBalance: new Prisma.Decimal('1000.00'),
        heldBalance: new Prisma.Decimal('0.00'),
        status: WalletStatus.ACTIVE,
      })),
    });

    const createdWallets = await prisma.wallet.findMany({
      where: { userId: { in: createdUsers.map((u) => u.id) } },
      select: { id: true, userId: true },
    });

    await prisma.ledgerEntry.createMany({
      data: createdWallets.map((w) => ({
        walletId: w.id,
        entryType: LedgerEntryType.TOPUP_CREDIT,
        amount: new Prisma.Decimal('1000.00'),
        balanceType: BalanceType.AVAILABLE,
        balanceAfter: new Prisma.Decimal('1000.00'),
        reference: `${runPrefix}:topup:${w.id}`,
      })),
    });

    const tokens = createdUsers.map((u) =>
      signHs256Jwt(
        { sub: u.id.toString(), email: u.email, role: u.role },
        JWT_SECRET,
      ),
    );

    writeFileSync(
      OUT_FILE,
      JSON.stringify({ serviceId: service.id.toString(), tokens }),
      'utf8',
    );
    console.log(
      `Prepared ${tokens.length} funded VERIFIED users (serviceId=${service.id.toString()}) -> ${OUT_FILE}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

await main();
