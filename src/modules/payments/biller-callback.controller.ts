import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../common/auth/public.decorator';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import {
  BILLER_GATEWAY,
  type BillerGatewayPort,
} from './ports/biller-gateway.port';

@ApiTags('Biller Callbacks')
@Controller('api/v1/callbacks')
export class BillerCallbackController {
  constructor(
    @Inject(BILLER_GATEWAY)
    private readonly billerGateway: BillerGatewayPort,
    private readonly paymentService: PaymentOrchestrationService,
  ) {}

  @Public()
  @Post(':billerCode')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Receive asynchronous biller payment status callback with HMAC verification and deduplication',
  })
  @ApiResponse({ status: 200, description: 'Callback processed or ignored idempotently' })
  @ApiResponse({ status: 401, description: 'Invalid callback signature' })
  async receiveCallback(
    @Param('billerCode') billerCode: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
    @Req() req: Request & { rawBody?: Buffer },
  ) {
    const rawBody = req.rawBody
      ? req.rawBody.toString('utf8')
      : JSON.stringify(body ?? {});
    const verified = this.billerGateway.verifyAndParseCallback(
      billerCode,
      headers,
      rawBody,
      body,
    );
    return this.paymentService.handleBillerCallback(billerCode, verified);
  }
}
