import { Transform } from 'class-transformer';
import { IsIn, Matches, IsOptional, IsString, MaxLength } from 'class-validator';
import { CheckoutQuoteDto } from './checkout-quote.dto';

export class PlaceOrderDto extends CheckoutQuoteDto {
  // Optional at validation only to permit replay of orders placed before versioning.
  @IsOptional()
  @IsString()
  @Matches(/^[0-9]{13}\.[a-f0-9]{64}$/)
  quoteVersion?: string;

  @IsOptional()
  @IsIn(['CARD', 'CASH_ON_DELIVERY'])
  paymentMethod?: 'CARD' | 'CASH_ON_DELIVERY';

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  customerNote?: string;
}
