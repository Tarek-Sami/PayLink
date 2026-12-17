import { Inject, Injectable } from '@nestjs/common';
import { InquiryStatus, Prisma } from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CatalogService } from '../catalog/catalog.service';
import { FeeService } from '../fees/fee.service';
import { CreateInquiryDto } from './dto/payments.dto';
import {
  BILLER_GATEWAY,
  type BillerGatewayPort,
} from './ports/biller-gateway.port';

@Injectable()
export class InquiryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogService: CatalogService,
    private readonly feeService: FeeService,
    @Inject(BILLER_GATEWAY)
    private readonly billerGateway: BillerGatewayPort,
  ) {}

  async createInquiry(userId: bigint, dto: CreateInquiryDto) {
    const service = await this.catalogService.getActiveServiceOrThrow(
      BigInt(dto.serviceId),
    );
    this.catalogService.validateRequiredFields(
      service.inputFields,
      dto.inputPayload,
    );

    const requestedAmount = dto.amount ? Money.of(dto.amount) : undefined;
    const billerResponse = await this.billerGateway.inquire({
      billerCode: service.biller.code,
      protocol: service.biller.protocol,
      serviceCode: service.code,
      customerReference: dto.customerReference.trim(),
      inputPayload: dto.inputPayload,
      requestedAmount,
    });

    this.catalogService.validatePaymentAmountAndInputs(
      service,
      billerResponse.billAmount,
      dto.inputPayload,
    );

    const feeResult = await this.feeService.calculateFee({
      billerId: service.billerId,
      serviceId: service.id,
      amount: billerResponse.billAmount,
    });
    const totalAmount = billerResponse.billAmount.add(feeResult.fee);

    const inquiry = await this.prisma.billInquiry.create({
      data: {
        userId,
        serviceId: service.id,
        customerReference: dto.customerReference.trim(),
        inputPayload: dto.inputPayload
          ? (dto.inputPayload as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        billAmount: billerResponse.billAmount.toDecimal(),
        calculatedFee: feeResult.fee.toDecimal(),
        totalAmount: totalAmount.toDecimal(),
        status: InquiryStatus.RETRIEVED,
        externalRef: billerResponse.externalRef ?? null,
      },
    });

    return {
      inquiryId: inquiry.id.toString(),
      serviceId: inquiry.serviceId.toString(),
      billerCode: service.biller.code,
      customerReference: inquiry.customerReference,
      billAmount: Money.of(inquiry.billAmount).toString(),
      fee: Money.of(inquiry.calculatedFee).toString(),
      total: Money.of(inquiry.totalAmount).toString(),
      status: inquiry.status,
      externalRef: inquiry.externalRef,
      createdAt: inquiry.createdAt,
    };
  }
}
