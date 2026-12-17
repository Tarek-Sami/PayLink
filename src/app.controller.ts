import {
  Controller,
  Get,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';
import { Public } from './common/auth/public.decorator';
import { PrismaService } from './common/prisma/prisma.service';
import { RabbitMqBrokerService } from './modules/messaging/rabbitmq-broker.service';

@ApiTags('Health')
@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly broker?: RabbitMqBrokerService,
  ) {}

  @Public()
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Public()
  @Get('health')
  @ApiOperation({
    summary: 'Liveness and readiness check verifying PostgreSQL and RabbitMQ',
  })
  @ApiResponse({ status: 200, description: 'Service is healthy and ready' })
  @ApiResponse({ status: 503, description: 'Dependency unavailable' })
  async getHealth() {
    let databaseStatus: 'up' | 'down' = 'up';
    if (this.prisma) {
      try {
        await this.prisma.$queryRaw`SELECT 1`;
      } catch {
        databaseStatus = 'down';
      }
    }

    const rabbitEnabled = process.env.RABBITMQ_ENABLED === 'true';
    const rabbitStatus: 'up' | 'down' | 'disabled' = !rabbitEnabled
      ? 'disabled'
      : this.broker?.isConnected()
        ? 'up'
        : 'down';

    if (databaseStatus === 'down' || rabbitStatus === 'down') {
      throw new ServiceUnavailableException({
        status: 'degraded',
        checks: { database: databaseStatus, rabbitmq: rabbitStatus },
      });
    }

    return {
      status: 'ok',
      checks: {
        database: databaseStatus,
        rabbitmq: rabbitStatus,
      },
    };
  }
}
