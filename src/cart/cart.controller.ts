import { Body, Controller, Post } from '@nestjs/common';
import { Tenant } from '../auth/tenant.decorator';
import { TenantContext } from '../auth/tenant.guard';
import { RateLimited } from '../rate-limit/rate-limit.guard';
import { CartService } from './cart.service';
import { ReserveDto } from './reserve.dto';
@Controller('cart')
export class CartController {
  constructor(private readonly service: CartService) {}
  @Post('reserve')
  @RateLimited('reserve')
  reserve(@Tenant() ctx: TenantContext, @Body() dto: ReserveDto) { return this.service.reserve(ctx, dto); }
}
