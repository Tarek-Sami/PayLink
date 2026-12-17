import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class RegisterDto {
  @ApiProperty({ example: 'Tarek Sami' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  fullName!: string;

  @ApiProperty({ example: 'tarek@paylink.example' })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: '01012345678' })
  @IsString()
  @Matches(/^01[0125][0-9]{8}$/, {
    message: 'phone must be a valid Egyptian mobile number',
  })
  phone!: string;

  @ApiProperty({ minLength: 8, example: 'StrongPass123!' })
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password!: string;
}
