import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString } from 'class-validator';
import {
  NotificationChannel,
  NotificationStatus,
} from '../../../../generated/prisma';

export class ListNotificationsQueryDto {
  @ApiPropertyOptional({ enum: NotificationStatus })
  @IsOptional()
  @IsEnum(NotificationStatus)
  status?: NotificationStatus;

  @ApiPropertyOptional({ enum: NotificationChannel })
  @IsOptional()
  @IsEnum(NotificationChannel)
  channel?: NotificationChannel;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiPropertyOptional({ example: '10' })
  @IsOptional()
  @IsString()
  paymentId?: string;
}
