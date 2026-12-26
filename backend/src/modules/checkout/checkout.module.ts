import { OrdersModule } from '../orders/orders.module';
import { Module } from '@nestjs/common';
import { DiscountsModule } from '../discounts/discounts.module';
import { ShippingModule } from '../shipping/shipping.module';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';

@Module({
  imports: [OrdersModule, ShippingModule, DiscountsModule],
  controllers: [CheckoutController],
  providers: [CheckoutService],
  exports: [CheckoutService],
})
export class CheckoutModule {}
