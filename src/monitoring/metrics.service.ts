import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';

export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  // Keep predefined error codes, not arbitrary error messages or stack details.
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
}

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  private readonly logger = new Logger('HttpAccess');
  readonly httpRequests = new Counter({
    name: 'marketplace_http_requests_total', help: 'API requests by bounded route, method and status',
    labelNames: ['route', 'method', 'status'] as const, registers: [this.registry],
  });
  readonly httpDuration = new Histogram({
    name: 'marketplace_http_request_duration_seconds', help: 'API request latency in seconds',
    labelNames: ['route', 'method'] as const, buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });
  readonly inFlight = new Gauge({
    name: 'marketplace_http_in_flight_requests', help: 'Active API requests', registers: [this.registry],
  });
  readonly rateLimitDecisions = new Counter({
    name: 'marketplace_rate_limit_decisions_total', help: 'Rate limiter decisions',
    labelNames: ['route', 'decision', 'scope'] as const, registers: [this.registry],
  });
  readonly checkoutEvents = new Counter({
    name: 'marketplace_checkout_events_total', help: 'Committed checkout outcomes (including idempotent replays)',
    labelNames: ['result'] as const, registers: [this.registry],
  });
  readonly expiredReleased = new Counter({
    name: 'marketplace_reservations_released_total', help: 'Number of expired holds restored in committed transactions',
    registers: [this.registry],
  });
  readonly expiryLag = new Gauge({
    name: 'marketplace_expiry_oldest_overdue_seconds', help: 'Age of oldest overdue hold observed on last complete worker scan',
    registers: [this.registry],
  });
  readonly pendingPaymentAge = new Gauge({
    name: 'marketplace_payment_oldest_pending_seconds',
    help: 'Age of oldest pending payment intent observed on last complete worker scan',
    registers: [this.registry],
  });
  readonly pgPool = new Gauge({
    name: 'marketplace_postgres_pool_connections', help: 'PostgreSQL pool connection counts',
    labelNames: ['state'] as const, registers: [this.registry],
  });
  readonly workerLastSuccess = new Gauge({
    name: 'marketplace_worker_last_success_timestamp_seconds', help: 'Unix timestamp of last completely successful worker scan (0 before first scan)',
    registers: [this.registry],
  });
  readonly workerEnabled = new Gauge({
    name: 'marketplace_worker_enabled', help: '1 when this instance runs the reservation worker',
    registers: [this.registry],
  });
  readonly workerRuns = new Counter({
    name: 'marketplace_worker_runs_total', help: 'Finished worker scans, by success or error',
    labelNames: ['result'] as const, registers: [this.registry],
  });
  readonly workerErrors = new Counter({
    name: 'marketplace_worker_errors_total', help: 'Worker errors by stage',
    labelNames: ['stage'] as const, registers: [this.registry],
  });
  readonly workerDuration = new Histogram({
    name: 'marketplace_worker_duration_seconds', help: 'Duration of a full worker scan',
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 120], registers: [this.registry],
  });
  readonly dependencyReady = new Gauge({
    name: 'marketplace_dependency_ready', help: 'Dependency readiness from bounded probes (1 up, 0 down)',
    labelNames: ['dependency'] as const, registers: [this.registry],
  });
  constructor() {
    // Separate registries allow two instances in one process without metric conflicts.
    collectDefaultMetrics({ register: this.registry, prefix: 'marketplace_node_' });
    this.dependencyReady.set({ dependency: 'postgres' }, 0);
    this.dependencyReady.set({ dependency: 'redis' }, 0);
    this.workerLastSuccess.set(0);
    this.workerEnabled.set(0);
    this.expiryLag.set(0);
    this.pendingPaymentAge.set(0);
  }
  middleware(req: Request, res: Response, next: NextFunction) {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const start = process.hrtime.bigint();
    // Never use user IDs, tenant IDs, idempotency keys, query strings or raw URLs
    // as metric labels or log fields; route cardinality is deliberately bounded.
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const route = path === '/cart/reserve' ? '/cart/reserve' :
      path === '/orders/checkout' ? '/orders/checkout' : 'other';
    const method = ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(req.method) ? req.method : 'OTHER';
    this.inFlight.inc();
    let recorded = false;
    const finish = (aborted: boolean) => {
      if (recorded) return;
      recorded = true;
      this.inFlight.dec();
      const duration = Number(process.hrtime.bigint() - start) / 1e9;
      const status = aborted ? '499' : String(res.statusCode);
      this.httpRequests.inc({ route, method, status });
      this.httpDuration.observe({ route, method }, duration);
      this.logger.log({ event: 'http_request', requestId, route, method, status: Number(status), durationMs: Math.round(duration * 1000) });
    };
    res.once('finish', () => finish(false));
    res.once('close', () => finish(!res.writableFinished));
    next();
  }
}
