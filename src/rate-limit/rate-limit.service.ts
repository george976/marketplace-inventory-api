import { Inject, Injectable } from '@nestjs/common';
import { SETTINGS, Settings } from '../config/config.module';
import { TenantContext } from '../auth/tenant.guard';
import { RedisService } from '../redis/redis.module';

export type RateRoute = 'reserve' | 'checkout';
export interface RateDecision {
  allowed: boolean;
  scope: 'user' | 'tenant' | 'none';
  retryAfterSeconds: number;
}

// One atomic Redis script checks BOTH limits before incrementing either counter.
// Windows start at the first accepted request and expire automatically. A denied
// request does not extend the window. Keys share a tenant hash slot for Redis Cluster.
const LIMIT_SCRIPT = `
local userLimit = tonumber(ARGV[1])
local tenantLimit = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
local function read(key)
  local count = tonumber(redis.call('GET', key) or '0')
  local ttl = redis.call('PTTL', key)
  if ttl == -1 then
    redis.call('PEXPIRE', key, window)
    ttl = window
  end
  return count, ttl
end
local u, ut = read(KEYS[1])
local t, tt = read(KEYS[2])
if u >= userLimit or t >= tenantLimit then
  local uwait = u >= userLimit and math.max(1, ut) or 0
  local twait = t >= tenantLimit and math.max(1, tt) or 0
  if twait > uwait then return {0, 2, twait} end
  return {0, 1, uwait}
end
local function accept(key)
  local count = redis.call('INCR', key)
  if count == 1 or redis.call('PTTL', key) < 0 then
    redis.call('PEXPIRE', key, window)
  end
end
accept(KEYS[1])
accept(KEYS[2])
return {1, 0, 0}
`;

@Injectable()
export class RateLimitService {
  constructor(private readonly redis: RedisService, @Inject(SETTINGS) private readonly settings: Settings) {}
  async check(ctx: TenantContext, route: RateRoute): Promise<RateDecision> {
    const prefix = `${this.settings.rateLimitPrefix}:{${ctx.tenantId}}:${route}`;
    const userLimit = route === 'reserve' ? this.settings.reserveUserLimit : this.settings.checkoutUserLimit;
    const tenantLimit = route === 'reserve' ? this.settings.reserveTenantLimit : this.settings.checkoutTenantLimit;
    const result = await this.redis.eval(LIMIT_SCRIPT,
      [`${prefix}:user:${ctx.userId}`, `${prefix}:tenant`],
      [userLimit, tenantLimit, this.settings.rateWindowMs]);
    if (!Array.isArray(result) || result.length !== 3 ||
      ![0, 1].includes(result[0]) || ![0, 1, 2].includes(result[1]) ||
      !Number.isInteger(result[2]) || result[2] < 0) throw new Error('Invalid rate limiter result');
    if (result[0] === 1) return { allowed: true, scope: 'none', retryAfterSeconds: 0 };
    return {
      allowed: false, scope: result[1] === 2 ? 'tenant' : 'user',
      retryAfterSeconds: Math.max(1, Math.ceil(result[2] / 1000)),
    };
  }
}
