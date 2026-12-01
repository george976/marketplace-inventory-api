import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { SETTINGS, Settings } from '../config/config.module';
import { Database } from '../database/database.module';
import { RedisService } from '../redis/redis.module';
import { MetricsService } from './metrics.service';

@Injectable()
export class OpsServer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OpsServer.name);
  private readonly server: Server;
  private stopping = false;
  constructor(
    private readonly db: Database,
    private readonly redis: RedisService,
    private readonly metrics: MetricsService,
    @Inject(SETTINGS) private readonly settings: Settings,
  ) {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        this.logger.warn({ event: 'ops_request_failed' });
        if (!res.headersSent) this.json(res, 503, { status: 'unavailable' });
        else res.end();
      });
    });
    this.server.requestTimeout = 5000;
    this.server.headersTimeout = 4000;
    this.server.keepAliveTimeout = 2000;
  }
  async onApplicationBootstrap() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.settings.opsPort, this.settings.opsHost, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.logger.log({ event: 'ops_listener_ready', port: this.port });
  }
  get port(): number { return (this.server.address() as AddressInfo).port; }
  async onModuleDestroy() {
    this.stopping = true;
    if (!this.server.listening) return;
    await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }
  private async probe() {
    const [postgres, redis] = await Promise.all([this.db.ping(), this.redis.ping()]);
    this.metrics.dependencyReady.set({ dependency: 'postgres' }, postgres ? 1 : 0);
    this.metrics.dependencyReady.set({ dependency: 'redis' }, redis ? 1 : 0);
    const pool = this.db.poolStats();
    this.metrics.pgPool.set({ state: 'total' }, pool.total);
    this.metrics.pgPool.set({ state: 'idle' }, pool.idle);
    this.metrics.pgPool.set({ state: 'waiting' }, pool.waiting);
    return { postgres, redis };
  }
  private json(res: ServerResponse, code: number, body: object) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'GET') return this.json(res, 404, { status: 'not_found' });
    switch (req.url) {
      case '/health/live':
        return this.json(res, this.stopping ? 503 : 200, { status: this.stopping ? 'stopping' : 'alive' });
      case '/health/ready': {
        const dependencies = await this.probe();
        const ready = !this.stopping && dependencies.postgres && dependencies.redis;
        return this.json(res, ready ? 200 : 503, {
          status: ready ? 'ready' : 'unavailable',
          checks: { postgres: dependencies.postgres ? 'up' : 'down', redis: dependencies.redis ? 'up' : 'down' },
        });
      }
      case '/metrics':
        // Scraping also refreshes dependency health. Metrics remain available
        // during outages, independently of the authenticated business server.
        await this.probe();
        const payload = await this.metrics.registry.metrics();
        res.writeHead(200, {
          'Content-Type': this.metrics.registry.contentType,
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        });
        return res.end(payload);
      default:
        return this.json(res, 404, { status: 'not_found' });
    }
  }
}
