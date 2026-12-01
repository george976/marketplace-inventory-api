import { BadRequestException, Body, Controller, Headers, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { isUUID } from 'class-validator';
import { Tenant } from '../auth/tenant.decorator';
import { TenantContext } from '../auth/tenant.guard';
import { RateLimited } from '../rate-limit/rate-limit.guard';
import { CheckoutDto } from './checkout.dto';
import { OrdersService } from './orders.service';
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}
  @Post('checkout')
  @RateLimited('checkout')
  async checkout(@Tenant() ctx: TenantContext, @Headers('idempotency-key') key: string | undefined,
    @Body() dto: CheckoutDto, @Res() response: Response) {
    if (typeof key !== 'string' || !isUUID(key, '4')) throw new BadRequestException('Idempotency-Key must be a UUID v4');
    const outcome = await this.orders.checkout(ctx, key.toLowerCase(), dto);
    response.setHeader('Cache-Control', 'no-store');
    response.status(outcome.status).json(outcome.body);
  }
}
