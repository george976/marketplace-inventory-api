import { Global, Module } from '@nestjs/common';

export const SETTINGS = Symbol('SETTINGS');
export interface Settings {
  databaseUrl: string;
  redisUrl: string;
  opsHost: string;
  opsPort: number;
  rateLimitPrefix: string;
  rateWindowMs: number;
  reserveUserLimit: number;
  reserveTenantLimit: number;
  checkoutUserLimit: number;
  checkoutTenantLimit: number;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  port: number;
  poolMax: number;
  expiryPollMs: number;
  workerEnabled: boolean;
  paymentMode: 'simulate' | 'pending';
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
function integer(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
export function loadSettings(): Settings {
  const jwtSecret = required('JWT_SECRET');
  if (Buffer.byteLength(jwtSecret) < 32) throw new Error('JWT_SECRET must contain at least 32 bytes');
  const paymentMode = process.env.PAYMENT_MODE ?? 'pending';
  if (paymentMode !== 'simulate' && paymentMode !== 'pending') throw new Error('Invalid PAYMENT_MODE');
  if (process.env.APP_ENV === 'production') {
    if (jwtSecret.startsWith('dev-only-')) throw new Error('Do not use the local JWT secret in production');
    if (paymentMode === 'simulate') throw new Error('Simulated payment is not allowed in production');
  }
  const redisUrl = required('REDIS_URL');
  const parsedRedis = new URL(redisUrl);
  if (!['redis:', 'rediss:'].includes(parsedRedis.protocol)) throw new Error('Invalid REDIS_URL scheme');
  const rateLimitPrefix = process.env.RATE_LIMIT_PREFIX ?? 'marketplace:rl:v1';
  if (!/^[a-zA-Z0-9:_-]{1,100}$/.test(rateLimitPrefix)) throw new Error('Invalid RATE_LIMIT_PREFIX');
  return {
    redisUrl,
    opsHost: process.env.OPS_HOST ?? '127.0.0.1',
    opsPort: integer('OPS_PORT', 3001, 0, 65535),
    rateLimitPrefix,
    rateWindowMs: integer('RATE_LIMIT_WINDOW_MS', 60000, 100, 3600000),
    reserveUserLimit: integer('RESERVE_USER_LIMIT', 30, 1, 100000),
    reserveTenantLimit: integer('RESERVE_TENANT_LIMIT', 3000, 1, 1000000),
    checkoutUserLimit: integer('CHECKOUT_USER_LIMIT', 60, 1, 100000),
    checkoutTenantLimit: integer('CHECKOUT_TENANT_LIMIT', 6000, 1, 1000000),
    databaseUrl: required('DATABASE_URL'), jwtSecret,
    jwtIssuer: required('JWT_ISSUER'), jwtAudience: required('JWT_AUDIENCE'),
    port: integer('PORT', 3000, 1, 65535),
    poolMax: integer('PG_POOL_MAX', 20, 1, 100),
    expiryPollMs: integer('EXPIRY_POLL_MS', 1000, 100, 60000),
    workerEnabled: process.env.WORKER_ENABLED !== 'false', paymentMode,
  };
}
@Global()
@Module({ providers: [{ provide: SETTINGS, useFactory: loadSettings }], exports: [SETTINGS] })
export class ConfigModule {}
