import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '../../../generated/prisma';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { AdminStatsService } from './admin-stats.service';
import { DailyStatsQueryDto } from './dto/payments.dto';

@ApiTags('Admin Reporting & Audit')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('api/v1/admin')
export class AdminStatsController {
  constructor(private readonly adminStatsService: AdminStatsService) {}

  @Get('stats/daily')
  @ApiOperation({
    summary: 'View daily payment counts, fees earned, commissions paid, and failures per biller (Admin)',
  })
  getDailyStats(@Query() query: DailyStatsQueryDto) {
    return this.adminStatsService.getDailyStats(query.date);
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'View recent money movement and admin audit logs (Admin)' })
  listAuditLogs() {
    return this.adminStatsService.listAuditLogs();
  }
}
