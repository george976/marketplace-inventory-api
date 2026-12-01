import {
  BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { isUUID } from 'class-validator';
import { verify } from 'jsonwebtoken';
import { SETTINGS, Settings } from '../config/config.module';

export interface TenantContext { tenantId: string; userId: string }
export type TenantRequest = Request & { tenant: TenantContext };

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(@Inject(SETTINGS) private readonly settings: Settings) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<TenantRequest>();
    const tenantId = req.headers['x-tenant-id'];
    if (typeof tenantId !== 'string' || !isUUID(tenantId, '4')) throw new BadRequestException('x-tenant-id must be a UUID v4');
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' ? /^Bearer ([^\s]+)$/i.exec(auth)?.[1] : undefined;
    if (!token) throw new UnauthorizedException('Bearer token required');
    let payload;
    try {
      payload = verify(token, this.settings.jwtSecret, {
        algorithms: ['HS256'], issuer: this.settings.jwtIssuer, audience: this.settings.jwtAudience,
        maxAge: '1h',
      });
    } catch { throw new UnauthorizedException('Invalid or expired access token'); }
    if (typeof payload === 'string' || typeof payload.exp !== 'number' ||
        typeof payload.sub !== 'string' || !isUUID(payload.sub, '4') ||
        typeof payload.tenantId !== 'string' || !isUUID(payload.tenantId, '4')) {
      throw new UnauthorizedException('Invalid access token claims');
    }
    if (payload.tenantId.toLowerCase() !== tenantId.toLowerCase()) throw new ForbiddenException('Tenant access denied');
    req.tenant = { tenantId: tenantId.toLowerCase(), userId: payload.sub.toLowerCase() };
    return true;
  }
}
