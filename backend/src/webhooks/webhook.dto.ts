import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { SIMULATE_PATTERN } from '../worker/simulate';

class WebhookDataDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  orderId: string;

  @IsOptional()
  @Matches(SIMULATE_PATTERN, {
    message: 'simulate must be ok, always_fail, fail_then_succeed:N or slow:N',
  })
  simulate?: string;
}

export class WebhookDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  eventId: string;

  @IsString()
  @IsNotEmpty()
  type: string;

  @IsObject()
  @ValidateNested()
  @Type(() => WebhookDataDto)
  data: WebhookDataDto;
}
