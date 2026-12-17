import 'dotenv/config';
import {
  BillerProtocol,
  CatalogStatus,
  FeeType,
  Prisma,
  PrismaClient,
  RuleScope,
  VerificationLevel,
} from '../generated/prisma';

const prisma = new PrismaClient();

export async function seedDatabase(client: PrismaClient = prisma): Promise<void> {
  // 1. Payment Policies (required before User registration FK)
  await client.paymentPolicy.upsert({
    where: { verificationLevel: VerificationLevel.BASIC },
    update: {},
    create: {
      verificationLevel: VerificationLevel.BASIC,
      dailyLimit: new Prisma.Decimal('2000.00'),
      minPayment: new Prisma.Decimal('5.00'),
      maxPayment: new Prisma.Decimal('1000.00'),
      velocityLimit: 5,
      velocityWindowSec: 60,
      blockDurationSec: 600,
    },
  });

  await client.paymentPolicy.upsert({
    where: { verificationLevel: VerificationLevel.VERIFIED },
    update: {},
    create: {
      verificationLevel: VerificationLevel.VERIFIED,
      dailyLimit: new Prisma.Decimal('25000.00'),
      minPayment: new Prisma.Decimal('5.00'),
      maxPayment: new Prisma.Decimal('10000.00'),
      velocityLimit: 5,
      velocityWindowSec: 60,
      blockDurationSec: 600,
    },
  });

  // 2. Default Fallback Fee Rule (idempotent check)
  const existingDefaultFee = await client.feeRule.findFirst({
    where: {
      ruleScope: RuleScope.DEFAULT,
      billerId: null,
      serviceId: null,
    },
  });

  if (!existingDefaultFee) {
    await client.feeRule.create({
      data: {
        ruleScope: RuleScope.DEFAULT,
        feeType: FeeType.FIXED,
        feeValue: new Prisma.Decimal('2.0000'),
        minimumFee: new Prisma.Decimal('2.00'),
        isActive: true,
      },
    });
  }

  // 3. Initial Biller Catalog (ElectroCo, AquaCo, TopUpNet)
  const electroCo = await client.biller.upsert({
    where: { code: 'ELECTROCO' },
    update: {},
    create: {
      code: 'ELECTROCO',
      name: 'ElectroCo Electricity',
      protocol: BillerProtocol.REST_JSON,
      status: CatalogStatus.ACTIVE,
    },
  });

  const electroService = await client.billerService.upsert({
    where: {
      billerId_code: { billerId: electroCo.id, code: 'ELECTRICITY_BILL' },
    },
    update: {},
    create: {
      billerId: electroCo.id,
      code: 'ELECTRICITY_BILL',
      name: 'Electricity Bill Payment',
      minAmount: new Prisma.Decimal('10.00'),
      maxAmount: new Prisma.Decimal('10000.00'),
      status: CatalogStatus.ACTIVE,
    },
  });

  await client.serviceInputField.upsert({
    where: {
      serviceId_fieldName: {
        serviceId: electroService.id,
        fieldName: 'meterNumber',
      },
    },
    update: {},
    create: {
      serviceId: electroService.id,
      fieldName: 'meterNumber',
      fieldType: 'string',
      isRequired: true,
      validationRule: '^[0-9]{6,14}$',
    },
  });

  const aquaCo = await client.biller.upsert({
    where: { code: 'AQUACO' },
    update: {},
    create: {
      code: 'AQUACO',
      name: 'AquaCo Water',
      protocol: BillerProtocol.SOAP_XML,
      status: CatalogStatus.ACTIVE,
    },
  });

  const aquaService = await client.billerService.upsert({
    where: {
      billerId_code: { billerId: aquaCo.id, code: 'WATER_BILL' },
    },
    update: {},
    create: {
      billerId: aquaCo.id,
      code: 'WATER_BILL',
      name: 'Water Bill Payment',
      minAmount: new Prisma.Decimal('10.00'),
      maxAmount: new Prisma.Decimal('5000.00'),
      status: CatalogStatus.ACTIVE,
    },
  });

  await client.serviceInputField.upsert({
    where: {
      serviceId_fieldName: {
        serviceId: aquaService.id,
        fieldName: 'subscriberAccount',
      },
    },
    update: {},
    create: {
      serviceId: aquaService.id,
      fieldName: 'subscriberAccount',
      fieldType: 'string',
      isRequired: true,
      validationRule: '^[A-Za-z0-9-]{5,20}$',
    },
  });

  const topUpNet = await client.biller.upsert({
    where: { code: 'TOPUPNET' },
    update: {},
    create: {
      code: 'TOPUPNET',
      name: 'TopUpNet Mobile',
      protocol: BillerProtocol.REST_JSON,
      status: CatalogStatus.ACTIVE,
    },
  });

  const topUpService = await client.billerService.upsert({
    where: {
      billerId_code: { billerId: topUpNet.id, code: 'MOBILE_TOPUP' },
    },
    update: {},
    create: {
      billerId: topUpNet.id,
      code: 'MOBILE_TOPUP',
      name: 'Mobile Recharge',
      minAmount: new Prisma.Decimal('5.00'),
      maxAmount: new Prisma.Decimal('1000.00'),
      status: CatalogStatus.ACTIVE,
    },
  });

  await client.serviceInputField.upsert({
    where: {
      serviceId_fieldName: {
        serviceId: topUpService.id,
        fieldName: 'phoneNumber',
      },
    },
    update: {},
    create: {
      serviceId: topUpService.id,
      fieldName: 'phoneNumber',
      fieldType: 'string',
      isRequired: true,
      validationRule: '^01[0125][0-9]{8}$',
    },
  });
}

const isDirectExecution =
  typeof require !== 'undefined' && require.main === module;

if (isDirectExecution) {
  seedDatabase()
    .then(async () => {
      await prisma.$disconnect();
      console.log('Seed completed successfully.');
    })
    .catch(async (error: unknown) => {
      console.error('Seed failed:', error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
