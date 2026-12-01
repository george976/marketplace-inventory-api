import {
  applyDecorators, CanActivate, ExecutionContext, HttpException, Injectable,
  ServiceUnavailableException, SetMetadata, UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { TenantRequest } from '../auth/tenant.guard';
import { MetricsService } from '../monitoring/metrics.service';
import { RateLimitService, RateRoute } from './rate-limit.service';

const ROUTE = Symbol('rate_limit_route');

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limits: RateLimitService,
    private readonly metrics: MetricsService,
  ) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const route = this.reflector.get<RateRoute>(ROUTE, context.getHandler());
    const req = context.switchToHttp().getRequest<TenantRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    // The global TenantGuard always runs before a method-level guard.
    if (!route || !req.tenant) throw new ServiceUnavailableException('Rate limiter not configured');
    let result;
    try { result = await this.limits.check(req.tenant, route); }
    catch {
      // Fail closed: no reservation or checkout mutation can bypass abuse controls.
      this.metrics.rateLimitDecisions.inc({ route, decision: 'unavailable', scope: 'backend' });
      res.setHeader('Retry-After', '1');
      throw new ServiceUnavailableException('Request temporarily unavailable; retry later');
    }
    if (!result.allowed) {
      this.metrics.rateLimitDecisions.inc({ route, decision: 'rejected', scope: result.scope });
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      throw new HttpException({ statusCode: 429, message: 'Too many requests. Retry later.' }, 429);
    }
    this.metrics.rateLimitDecisions.inc({ route, decision: 'allowed', scope: 'none' });
    return true;
  }
}
export function RateLimited(route: RateRoute) {
  return applyDecorators(SetMetadata(ROUTE, route), UseGuards(RateLimitGuard));
}
