import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { UserRole } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { CatalogService } from './catalog.service';
import {
  CreateBillerDto,
  CreateServiceDto,
  UpdateBillerDto,
  UpdateServiceDto,
} from './dto/catalog.dto';

@ApiTags('Biller Catalog')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1')
export class CatalogController {
  constructor(private readonly catalogService: CatalogService) {}

  @Get('billers')
  @ApiOperation({
    summary: 'List active billers, services, and required input fields',
  })
  @ApiResponse({ status: 200, description: 'Active billers' })
  listActiveBillers() {
    return this.catalogService.listActiveBillers();
  }

  @Get('services/:id')
  @ApiOperation({ summary: 'Get service details and required input fields' })
  @ApiResponse({ status: 200, description: 'Service details' })
  getService(@Param('id', ParseIntPipe) id: number) {
    return this.catalogService.getServiceById(BigInt(id));
  }

  @Get('admin/billers')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'List all billers including disabled (Admin)' })
  listAllBillers() {
    return this.catalogService.listAllBillers();
  }

  @Post('admin/billers')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Create a new biller (Admin)' })
  createBiller(
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: CreateBillerDto,
  ) {
    return this.catalogService.createBiller(BigInt(admin.userId), dto);
  }

  @Patch('admin/billers/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update or disable/enable a biller (Admin)' })
  updateBiller(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: UpdateBillerDto,
  ) {
    return this.catalogService.updateBiller(
      BigInt(id),
      BigInt(admin.userId),
      dto,
    );
  }

  @Post('admin/services')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Create a biller service (Admin)' })
  createService(
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: CreateServiceDto,
  ) {
    return this.catalogService.createService(BigInt(admin.userId), dto);
  }

  @Patch('admin/services/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update or disable/enable a service (Admin)' })
  updateService(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: UpdateServiceDto,
  ) {
    return this.catalogService.updateService(
      BigInt(id),
      BigInt(admin.userId),
      dto,
    );
  }
}
