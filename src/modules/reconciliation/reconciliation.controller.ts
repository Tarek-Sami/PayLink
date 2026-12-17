import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { UserRole } from '../../../generated/prisma';
import { type AuthenticatedUser } from '../../common/auth/auth.types';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { IngestSettlementDto, ListReportsQueryDto } from './dto/reconciliation.dto';
import { ReconciliationService } from './reconciliation.service';

@ApiTags('Reconciliation')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/reconciliation')
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Post('settlements')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Upload a biller CSV or JSON settlement file for independent reconciliation',
  })
  ingestSettlement(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: IngestSettlementDto,
  ) {
    return this.reconciliationService.ingestSettlement(
      BigInt(user.userId),
      dto,
    );
  }

  @Get('reports')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({ summary: 'List generated reconciliation reports' })
  listReports(@Query() query: ListReportsQueryDto) {
    return this.reconciliationService.listReports(query);
  }

  @Get('reports/:id')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Inspect a reconciliation report and its matched/mismatched records',
  })
  @ApiParam({ name: 'id', example: 1 })
  getReport(@Param('id', ParseIntPipe) id: number) {
    return this.reconciliationService.getReportById(BigInt(id));
  }

  @Get('discrepancies')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary: 'List all settlement discrepancies awaiting support review',
  })
  listDiscrepancies() {
    return this.reconciliationService.listDiscrepancies();
  }
}
