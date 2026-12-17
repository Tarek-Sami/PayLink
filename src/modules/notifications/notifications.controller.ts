import {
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
import { ListNotificationsQueryDto } from './dto/notifications.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @Roles(UserRole.CUSTOMER, UserRole.AGENT, UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary: 'List notifications (customers see own; Support/Admin can filter all)',
  })
  listNotifications(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListNotificationsQueryDto,
  ) {
    return this.notificationsService.listNotifications(
      BigInt(user.userId),
      user.role,
      query,
    );
  }

  @Post(':id/retry')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Manually retry an UNDELIVERED or RETRYING notification',
  })
  @ApiParam({ name: 'id', example: 1 })
  retryNotification(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.notificationsService.manualRetry(
      BigInt(id),
      BigInt(user.userId),
    );
  }
}
