import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { sign } from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/config/bootstrap';
import { RedisService } from '../src/redis/redis.module';
import { OpsServer } from '../src/monitoring/ops.service';
import { RateLimitService } from '../src/rate-limit/rate-limit.service';
import { SETTINGS, Settings } from '../src/config/config.module';

const a = randomUUID();
const b = randomUUID();
const rateTenant = randomUUID();
const isolatedTenant = randomUUID();
const tenants = [a,b,rateTenant,isolatedTenant];
const testPrefix = `marketplace:test:${randomUUID()}`;
const user = randomUUID();
const otherUser = randomUUID();
const secret = 'dev-only-integration-test-secret-at-least-32bytes';
const sharedItem = randomUUID();
const aOnlyItem = randomUUID();
let admin: Pool;
let runtime: Pool;
let apps: INestApplication[] = [];

function token(tenant: string, subject = user) {
  return sign({ tenantId: tenant }, secret, {
    algorithm: 'HS256', subject, issuer: 'test-issuer', audience: 'test-api', expiresIn: '30m',
  });
}
function reserve(itemId: string, tenant = a, subject = user, appIndex = 0, quantity = 1) {
  return request(apps[appIndex].getHttpServer()).post('/cart/reserve')
    .set('x-tenant-id', tenant).set('Authorization', `Bearer ${token(tenant, subject)}`)
    .send({ itemId, quantity, userId: subject });
}
function checkout(reservationId: string, key = randomUUID(), amount = 500, tenant = a, subject = user, appIndex = 0) {
  return request(apps[appIndex].getHttpServer()).post('/orders/checkout')
    .set('x-tenant-id', tenant).set('Authorization', `Bearer ${token(tenant, subject)}`)
    .set('Idempotency-Key', key).send({ reservationId, amount });
}
async function item(stock = 2, tenant = a, id = randomUUID()) {
  await admin.query("INSERT INTO marketplace.items(tenant_id,id,name,available,unit_price,currency) VALUES ($1,$2,'Test item',$3,500,'USD')", [tenant, id, stock]);
  return id;
}
async function available(id: string, tenant = a) {
  const { rows } = await admin.query('SELECT available FROM marketplace.items WHERE tenant_id=$1 AND id=$2', [tenant, id]);
  return rows[0].available;
}
async function backdate(id: string) {
  // Preserve the exact TTL constraint while making the reservation expired.
  await admin.query(`UPDATE marketplace.reservations
    SET created_at=created_at - interval '4 minutes', expires_at=expires_at - interval '4 minutes'
    WHERE tenant_id=$1 AND id=$2`, [a, id]);
}
async function waitFor(predicate: () => Promise<boolean>, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for background worker');
}
async function count(table: 'orders' | 'payment_intents', orderId?: string) {
  const column = table === 'orders' ? 'id' : 'order_id';
  const { rows } = await admin.query(`SELECT count(*)::int AS n FROM marketplace.${table} WHERE tenant_id=$1 AND ($2::uuid IS NULL OR ${column}=$2)`, [a, orderId ?? null]);
  return rows[0].n;
}

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.DATABASE_URL || !process.env.REDIS_URL) {
    throw new Error('Set ADMIN_DATABASE_URL, DATABASE_URL and REDIS_URL to migrated test services (or use docker compose --profile test run --rm tests)');
  }
  process.env.JWT_SECRET = secret;
  process.env.JWT_ISSUER = 'test-issuer';
  process.env.JWT_AUDIENCE = 'test-api';
  process.env.APP_ENV = 'test';
  process.env.EXPIRY_POLL_MS = '200';
  process.env.WORKER_ENABLED = 'true';
  process.env.PAYMENT_MODE = 'simulate';
  process.env.OPS_HOST = '127.0.0.1';
  process.env.OPS_PORT = '0'; // each independent Nest app gets a free port
  process.env.RATE_LIMIT_PREFIX = testPrefix;
  process.env.RATE_LIMIT_WINDOW_MS = '60000';
  process.env.RESERVE_USER_LIMIT = '20';
  process.env.RESERVE_TENANT_LIMIT = '40';
  process.env.CHECKOUT_USER_LIMIT = '30';
  process.env.CHECKOUT_TENANT_LIMIT = '100';
  admin = new Pool({ connectionString: process.env.ADMIN_DATABASE_URL });
  runtime = new Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query("INSERT INTO marketplace.tenants(id,name) VALUES ($1,'Test A'),($2,'Test B'),($3,'Rate Test'),($4,'Isolated Test')", tenants);
  await item(2, a, sharedItem);
  await item(7, b, sharedItem);
  await item(1, a, aOnlyItem);
  // Two independent NestJS applications and pools emulate horizontal replicas.
  for (let i = 0; i < 2; i++) {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = module.createNestApplication({ logger: false });
    configureApp(app);
    apps.push(app);
    await app.init();
  }
});
afterAll(async () => {
  await Promise.all(apps.map(app => app.close()));
  if (runtime) await runtime.end();
  if (admin) {
    try {
      for (const table of ['idempotency','payment_intents','orders','reservations','items']) {
        await admin.query(`DELETE FROM marketplace.${table} WHERE tenant_id=ANY($1::uuid[])`, [tenants]);
      }
      await admin.query('DELETE FROM marketplace.tenants WHERE id=ANY($1::uuid[])', [tenants]);
    } finally { await admin.end(); }
  }
});

describe('Inventory & checkout (real PostgreSQL, two NestJS instances)', () => {
  it('allows exactly 2 of 10 one-unit parallel reservations and never oversells', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      reserve(sharedItem, a, randomUUID(), i % 2)));
    expect(responses.filter(r => r.status === 201)).toHaveLength(2);
    expect(responses.filter(r => r.status === 409 && r.body.message === 'Out of stock')).toHaveLength(8);
    expect(await available(sharedItem)).toBe(0);
    expect(await available(sharedItem, b)).toBe(7);
    const { rows } = await admin.query(`SELECT count(*)::int AS n, sum(quantity)::int AS held,
      bool_and(expires_at-created_at=interval '3 minutes') AS ttl
      FROM marketplace.reservations WHERE tenant_id=$1 AND item_id=$2 AND status='HELD'`, [a, sharedItem]);
    expect(rows[0]).toEqual({ n: 2, held: 2, ttl: true });
  });

  it('replays the original 201 for parallel retries, with only one order and payment', async () => {
    const id = await item(1);
    const hold = await reserve(id);
    expect(hold.status).toBe(201);
    const key = randomUUID();
    const before = await count('orders');
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      checkout(hold.body.reservationId, key, 500, a, user, i % 2)));
    expect(responses.every(r => r.status === 201)).toBe(true);
    const original = responses[0].body;
    for (const r of responses) expect(r.body).toEqual(original);
    expect(await count('orders')).toBe(before + 1);
    expect(await count('payment_intents', original.orderId)).toBe(1);
    await waitFor(async () => {
      const { rows } = await admin.query("SELECT status FROM marketplace.payment_intents WHERE tenant_id=$1 AND order_id=$2", [a, original.orderId]);
      return rows[0]?.status === 'SIMULATED';
    });
    expect((await checkout(hold.body.reservationId, key)).body).toEqual(original);
    expect((await checkout(hold.body.reservationId, key, 501)).status).toBe(409);
    expect((await checkout(hold.body.reservationId)).status).toBe(409);
    await backdate(hold.body.reservationId);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(await available(id)).toBe(0); // checked-out stock is never refunded
  });

  it('rejects a second checkout even with two different keys racing', async () => {
    const id = await item(1);
    const hold = await reserve(id);
    const responses = await Promise.all([checkout(hold.body.reservationId), checkout(hold.body.reservationId, randomUUID(), 500, a, user, 1)]);
    expect(responses.map(r => r.status).sort()).toEqual([201,409]);
    const order = responses.find(r => r.status === 201)!;
    expect(await count('payment_intents', order.body.orderId)).toBe(1);
  });

  it('restores expired stock automatically exactly once and disallows expired checkout', async () => {
    const id = await item(1);
    const hold = await reserve(id);
    expect(hold.status).toBe(201);
    expect(await available(id)).toBe(0);
    await backdate(hold.body.reservationId);
    expect((await checkout(hold.body.reservationId)).status).toBe(409);
    await waitFor(async () => (await available(id)) === 1);
    // Let both workers run extra cycles to catch double releases.
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(await available(id)).toBe(1);
    const state = await admin.query('SELECT status FROM marketplace.reservations WHERE tenant_id=$1 AND id=$2', [a, hold.body.reservationId]);
    expect(state.rows[0].status).toBe('EXPIRED');
    expect((await reserve(id)).status).toBe(201);
    expect(await available(id)).toBe(0);
  });

  it('rejects missing headers, spoofed tenants, wrong users, and cross-tenant resource IDs', async () => {
    const api = request(apps[0].getHttpServer());
    expect((await api.post('/cart/reserve').send({})).status).toBe(400);
    expect((await api.post('/cart/reserve').set('x-tenant-id', a).send({})).status).toBe(401);
    expect((await api.post('/cart/reserve').set('x-tenant-id', b).set('Authorization', `Bearer ${token(a)}`)
      .send({ itemId: sharedItem, quantity: 1, userId: user })).status).toBe(403);
    expect((await api.post('/cart/reserve').set('x-tenant-id', a).set('Authorization', `Bearer ${token(a)}`)
      .send({ itemId: sharedItem, quantity: 1, userId: otherUser })).status).toBe(403);
    expect((await reserve(aOnlyItem, b)).status).toBe(404);
    const hold = await reserve(aOnlyItem);
    expect(hold.status).toBe(201);
    expect((await checkout(hold.body.reservationId, randomUUID(), 500, b)).status).toBe(404);
    expect((await checkout(hold.body.reservationId, randomUUID(), 500, a, otherUser)).status).toBe(404);
    expect((await checkout(hold.body.reservationId)).status).toBe(201);
    expect(await available(sharedItem, b)).toBe(7);
  });

  it('rejects price manipulation and invalid quantities; key reuse retains the original error', async () => {
    const id = await item(1);
    expect((await reserve(id, a, user, 0, 0)).status).toBe(400);
    expect((await reserve(id, a, user, 0, 1.5)).status).toBe(400);
    const hold = await reserve(id);
    const key = randomUUID();
    const invalid = await checkout(hold.body.reservationId, key, 1);
    expect(invalid.status).toBe(422);
    expect((await checkout(hold.body.reservationId, key, 1)).body).toEqual(invalid.body);
    expect((await checkout(hold.body.reservationId, key, 500)).status).toBe(409);
    expect((await checkout(hold.body.reservationId)).status).toBe(201);
  });

  it('enforces RLS even if a developer forgets the SQL tenant filter', async () => {
    const client = await runtime.connect();
    try {
      expect((await client.query('SELECT id FROM marketplace.items')).rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [a]);
      const { rows } = await client.query('SELECT tenant_id FROM marketplace.items');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(r => r.tenant_id === a)).toBe(true);
      expect((await client.query('UPDATE marketplace.items SET available=99 WHERE tenant_id=$1', [b])).rowCount).toBe(0);
      await client.query('COMMIT');
      expect((await client.query('SELECT id FROM marketplace.items')).rowCount).toBe(0);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('enforces shared user and tenant rate limits across replicas, without inventory mutations on denied requests', async () => {
    const id = await item(100, rateTenant);
    await item(100, isolatedTenant, id);
    const customer = randomUUID();
    const burst = await Promise.all(Array.from({ length: 21 }, (_, i) =>
      reserve(id, rateTenant, customer, i % 2)));
    expect(burst.filter(r => r.status === 201)).toHaveLength(20);
    const denied = burst.filter(r => r.status === 429);
    expect(denied).toHaveLength(1);
    expect(Number(denied[0].headers['retry-after'])).toBeGreaterThan(0);
    expect(await available(id, rateTenant)).toBe(80);

    // One user exhausting their quota does not block a different user or tenant.
    expect((await reserve(id, rateTenant, randomUUID(), 1)).status).toBe(201);
    expect((await reserve(id, isolatedTenant, customer, 0)).status).toBe(201);
    const aggregate = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      reserve(id, rateTenant, randomUUID(), i % 2)));
    expect(aggregate.filter(r => r.status === 201)).toHaveLength(19);
    expect(aggregate.filter(r => r.status === 429)).toHaveLength(1);
    expect(await available(id, rateTenant)).toBe(60);
    expect(await available(id, isolatedTenant)).toBe(99);
  });

  it('also limits repeated checkout requests without breaking idempotency', async () => {
    const customer = randomUUID();
    const id = await item(1, isolatedTenant);
    const hold = await reserve(id, isolatedTenant, customer);
    expect(hold.status).toBe(201);
    const key = randomUUID();
    const attempts = await Promise.all(Array.from({ length: 31 }, (_, i) =>
      checkout(hold.body.reservationId, key, 500, isolatedTenant, customer, i % 2)));
    const success = attempts.filter(r => r.status === 201);
    expect(success).toHaveLength(30);
    expect(attempts.filter(r => r.status === 429)).toHaveLength(1);
    for (const response of success) expect(response.body).toEqual(success[0].body);
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM marketplace.orders
      WHERE tenant_id=$1 AND reservation_id=$2`, [isolatedTenant, hold.body.reservationId]);
    expect(rows[0].n).toBe(1);
  });

  it('resets the atomic Redis limit when the window expires', async () => {
    const redis = apps[0].get(RedisService);
    const cfg = apps[0].get<Settings>(SETTINGS);
    const short = new RateLimitService(redis, {
      ...cfg, rateLimitPrefix: `${testPrefix}:short`, reserveUserLimit: 1,
      reserveTenantLimit: 1, rateWindowMs: 300,
    });
    const ctx = { tenantId: randomUUID(), userId: randomUUID() };
    expect((await short.check(ctx, 'reserve')).allowed).toBe(true);
    expect((await short.check(ctx, 'reserve')).allowed).toBe(false);
    await waitFor(async () => (await short.check(ctx, 'reserve')).allowed, 3000);
  });

  it('exposes internal-only health and Prometheus metrics without tenant identifiers', async () => {
    const urls = apps.map(app => `http://127.0.0.1:${app.get(OpsServer).port}`);
    expect((await request(urls[0]).get('/health/live')).body).toEqual({ status: 'alive' });
    const ready = await request(urls[0]).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ postgres: 'up', redis: 'up' });
    const responses = await Promise.all(urls.map(url => request(url).get('/metrics')));
    expect(responses.every(r => r.status === 200)).toBe(true);
    const metrics = responses.map(r => r.text).join('\n');
    expect(metrics).toContain('marketplace_http_requests_total');
    expect(metrics).toMatch(/marketplace_http_requests_total\{[^\n]*status="429"/);
    expect(metrics).toMatch(/marketplace_rate_limit_decisions_total\{[^\n]*decision="rejected"/);
    expect(metrics).toMatch(/marketplace_checkout_events_total\{result="replayed"\}/);
    expect(metrics).toMatch(/marketplace_reservations_released_total [1-9]/);
    expect(metrics).toContain('marketplace_worker_last_success_timestamp_seconds');
    expect(metrics).not.toContain(rateTenant);
    expect(metrics).not.toContain(user);
    expect((await request(apps[0].getHttpServer()).get('/metrics')).status).toBe(404);
  });

  it('fails closed on a disconnected Redis client, while liveness and metrics remain available', async () => {
    const id = await item(1, isolatedTenant);
    const redis = apps[0].get(RedisService);
    redis.onApplicationShutdown(); // real client disconnected, not a mocked Redis response
    const response = await reserve(id, isolatedTenant, randomUUID(), 0);
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(await available(id, isolatedTenant)).toBe(1);
    const ops = request(`http://127.0.0.1:${apps[0].get(OpsServer).port}`);
    expect((await ops.get('/health/live')).status).toBe(200);
    const ready = await ops.get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.checks.redis).toBe('down');
    const scrape = await ops.get('/metrics');
    expect(scrape.status).toBe(200);
    expect(scrape.text).toMatch(/marketplace_dependency_ready\{dependency="redis"\} 0/);
    expect(scrape.text).toMatch(/marketplace_rate_limit_decisions_total\{[^\n]*decision="unavailable"/);
    expect((await reserve(id, isolatedTenant, randomUUID(), 1)).status).toBe(201);
  });

});
