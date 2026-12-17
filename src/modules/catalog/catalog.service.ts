import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Biller,
  BillerService,
  CatalogStatus,
  Prisma,
  ServiceInputField,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  CreateBillerDto,
  CreateServiceDto,
  UpdateBillerDto,
  UpdateServiceDto,
} from './dto/catalog.dto';

export type ServiceWithBillerAndFields = BillerService & {
  biller: Biller;
  inputFields: ServiceInputField[];
};

const ACTIVE_SERVICE_CACHE_TTL_MS = 3_000;

@Injectable()
export class CatalogService {
  private readonly activeServiceCache = new Map<
    string,
    { value: ServiceWithBillerAndFields; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async listActiveBillers() {
    const billers = await this.prisma.biller.findMany({
      where: { status: CatalogStatus.ACTIVE },
      include: {
        services: {
          where: { status: CatalogStatus.ACTIVE },
          include: { inputFields: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });

    return billers.map((biller) => this.serializeBiller(biller));
  }

  async listAllBillers() {
    const billers = await this.prisma.biller.findMany({
      include: {
        services: {
          include: { inputFields: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });
    return billers.map((biller) => this.serializeBiller(biller));
  }

  async getServiceById(serviceId: bigint) {
    const service = await this.prisma.billerService.findUnique({
      where: { id: serviceId },
      include: { biller: true, inputFields: true },
    });
    if (!service) {
      throw new NotFoundException('Service not found');
    }
    return {
      ...this.serializeService(service),
      billerCode: service.biller.code,
      billerName: service.biller.name,
      billerStatus: service.biller.status,
      protocol: service.biller.protocol,
    };
  }

  async getActiveServiceOrThrow(
    serviceId: bigint,
  ): Promise<ServiceWithBillerAndFields> {
    const cacheKey = serviceId.toString();
    const cached = this.activeServiceCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const service = await this.prisma.billerService.findUnique({
      where: { id: serviceId },
      include: { biller: true, inputFields: true },
    });
    if (!service) {
      throw new NotFoundException('Service not found');
    }
    if (service.biller.status !== CatalogStatus.ACTIVE) {
      throw new BadRequestException(
        `Biller ${service.biller.code} is currently disabled`,
      );
    }
    if (service.status !== CatalogStatus.ACTIVE) {
      throw new BadRequestException(
        `Service ${service.code} is currently disabled`,
      );
    }

    this.activeServiceCache.set(cacheKey, {
      value: service,
      expiresAt: now + ACTIVE_SERVICE_CACHE_TTL_MS,
    });
    return service;
  }

  validatePaymentAmountAndInputs(
    service: ServiceWithBillerAndFields,
    amount: Money,
    inputPayload?: Record<string, unknown>,
  ): void {
    const min = Money.of(service.minAmount);
    const max = Money.of(service.maxAmount);
    if (amount.lt(min) || amount.gt(max)) {
      throw new BadRequestException(
        `Payment amount ${amount.toString()} must be between ${min.toString()} and ${max.toString()} EGP`,
      );
    }

    this.validateRequiredFields(service.inputFields, inputPayload);
  }

  validateRequiredFields(
    inputFields: ServiceInputField[],
    inputPayload?: Record<string, unknown>,
  ): void {
    const payload = inputPayload ?? {};
    for (const field of inputFields) {
      const rawValue = payload[field.fieldName];
      const missing =
        rawValue === undefined ||
        rawValue === null ||
        (typeof rawValue === 'string' && rawValue.trim() === '');

      if (field.isRequired && missing) {
        throw new BadRequestException(
          `Missing required input field: ${field.fieldName}`,
        );
      }

      if (!missing && field.validationRule) {
        if (
          typeof rawValue !== 'string' &&
          typeof rawValue !== 'number' &&
          typeof rawValue !== 'boolean'
        ) {
          throw new BadRequestException(
            `Invalid format for input field: ${field.fieldName}`,
          );
        }
        const regex = new RegExp(field.validationRule);
        if (!regex.test(`${rawValue}`)) {
          throw new BadRequestException(
            `Invalid format for input field: ${field.fieldName}`,
          );
        }
      }
    }
  }

  async createBiller(actorUserId: bigint, dto: CreateBillerDto) {
    const code = dto.code.trim().toUpperCase();
    try {
      const biller = await this.prisma.runInTransaction(async (tx) => {
        const created = await tx.biller.create({
          data: {
            code,
            name: dto.name.trim(),
            protocol: dto.protocol,
            status: dto.status ?? CatalogStatus.ACTIVE,
            callbackUrl: dto.callbackUrl?.trim() ?? null,
          },
          include: { services: { include: { inputFields: true } } },
        });

        await this.auditService.record(
          {
            actorUserId,
            action: 'BILLER_CREATED',
            entityType: 'BILLER',
            entityReference: created.id.toString(),
            reason: `Admin created biller ${code}`,
            metadata: { code, protocol: created.protocol },
          },
          tx,
        );

        return created;
      });
      return this.serializeBiller(biller);
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(`Biller code ${code} already exists`);
      }
      throw error;
    }
  }

  async updateBiller(
    billerId: bigint,
    actorUserId: bigint,
    dto: UpdateBillerDto,
  ) {
    const existing = await this.prisma.biller.findUnique({
      where: { id: billerId },
    });
    if (!existing) {
      throw new NotFoundException('Biller not found');
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.biller.update({
        where: { id: billerId },
        data: {
          name: dto.name?.trim() ?? existing.name,
          status: dto.status ?? existing.status,
          callbackUrl:
            dto.callbackUrl !== undefined
              ? dto.callbackUrl.trim()
              : existing.callbackUrl,
        },
        include: { services: { include: { inputFields: true } } },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'BILLER_UPDATED',
          entityType: 'BILLER',
          entityReference: billerId.toString(),
          reason: `Admin updated biller ${saved.code}`,
          metadata: { status: saved.status },
        },
        tx,
      );

      return saved;
    });

    this.activeServiceCache.clear();
    return this.serializeBiller(updated);
  }

  async createService(actorUserId: bigint, dto: CreateServiceDto) {
    const billerId = BigInt(dto.billerId);
    const biller = await this.prisma.biller.findUnique({
      where: { id: billerId },
    });
    if (!biller) {
      throw new NotFoundException('Biller not found');
    }

    const minAmount = Money.of(dto.minAmount);
    const maxAmount = Money.of(dto.maxAmount);
    if (!minAmount.isPositive() || maxAmount.lt(minAmount)) {
      throw new BadRequestException(
        'Invalid minAmount/maxAmount range for service',
      );
    }

    const code = dto.code.trim().toUpperCase();
    try {
      const created = await this.prisma.runInTransaction(async (tx) => {
        const service = await tx.billerService.create({
          data: {
            billerId,
            code,
            name: dto.name.trim(),
            minAmount: minAmount.toDecimal(),
            maxAmount: maxAmount.toDecimal(),
            status: dto.status ?? CatalogStatus.ACTIVE,
            inputFields: dto.inputFields?.length
              ? {
                  create: dto.inputFields.map((field) => ({
                    fieldName: field.fieldName.trim(),
                    fieldType: field.fieldType.trim(),
                    isRequired: field.isRequired,
                    validationRule: field.validationRule?.trim() ?? null,
                  })),
                }
              : undefined,
          },
          include: { inputFields: true },
        });

        await this.auditService.record(
          {
            actorUserId,
            action: 'SERVICE_CREATED',
            entityType: 'SERVICE',
            entityReference: service.id.toString(),
            reason: `Admin created service ${code} under biller ${biller.code}`,
          },
          tx,
        );

        return service;
      });
      this.activeServiceCache.clear();
      return this.serializeService(created);
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `Service code ${code} already exists for biller ${biller.code}`,
        );
      }
      throw error;
    }
  }

  async updateService(
    serviceId: bigint,
    actorUserId: bigint,
    dto: UpdateServiceDto,
  ) {
    const existing = await this.prisma.billerService.findUnique({
      where: { id: serviceId },
    });
    if (!existing) {
      throw new NotFoundException('Service not found');
    }

    const minAmount = dto.minAmount
      ? Money.of(dto.minAmount)
      : Money.of(existing.minAmount);
    const maxAmount = dto.maxAmount
      ? Money.of(dto.maxAmount)
      : Money.of(existing.maxAmount);
    if (!minAmount.isPositive() || maxAmount.lt(minAmount)) {
      throw new BadRequestException(
        'Invalid minAmount/maxAmount range for service',
      );
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      const saved = await tx.billerService.update({
        where: { id: serviceId },
        data: {
          name: dto.name?.trim() ?? existing.name,
          minAmount: minAmount.toDecimal(),
          maxAmount: maxAmount.toDecimal(),
          status: dto.status ?? existing.status,
        },
        include: { inputFields: true },
      });

      await this.auditService.record(
        {
          actorUserId,
          action: 'SERVICE_UPDATED',
          entityType: 'SERVICE',
          entityReference: serviceId.toString(),
          reason: `Admin updated service ${saved.code}`,
          metadata: { status: saved.status },
        },
        tx,
      );

      return saved;
    });

    this.activeServiceCache.delete(serviceId.toString());
    return this.serializeService(updated);
  }

  private serializeBiller(
    biller: Biller & {
      services: (BillerService & { inputFields: ServiceInputField[] })[];
    },
  ) {
    return {
      id: biller.id.toString(),
      code: biller.code,
      name: biller.name,
      protocol: biller.protocol,
      status: biller.status,
      callbackUrl: biller.callbackUrl,
      services: biller.services.map((s) => this.serializeService(s)),
    };
  }

  private serializeService(
    service: BillerService & { inputFields: ServiceInputField[] },
  ) {
    return {
      id: service.id.toString(),
      billerId: service.billerId.toString(),
      code: service.code,
      name: service.name,
      minAmount: Money.of(service.minAmount).toString(),
      maxAmount: Money.of(service.maxAmount).toString(),
      status: service.status,
      inputFields: service.inputFields.map((f) => ({
        id: f.id.toString(),
        fieldName: f.fieldName,
        fieldType: f.fieldType,
        isRequired: f.isRequired,
        validationRule: f.validationRule,
      })),
    };
  }
}
