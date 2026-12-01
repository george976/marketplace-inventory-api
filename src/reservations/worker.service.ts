import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SETTINGS, Settings } from '../config/config.module';
import { Database } from '../database/database.module';
import { PaymentService } from '../payments/payments.module';
import { ExpiryService } from './expiry.service';
import { MetricsService, safeErrorCode } from '../monitoring/metrics.service';

@Injectable()
export class ReservationWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReservationWorker.name);
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(
    private readonly db: Database,
    private readonly expiry: ExpiryService,
    private readonly payments: PaymentService,
    private readonly metrics: MetricsService,
    @Inject(SETTINGS) private readonly settings: Settings,
  ) {}
  onApplicationBootstrap() {
    this.metrics.workerEnabled.set(this.settings.workerEnabled ? 1 : 0);
    if (this.settings.workerEnabled) this.schedule(0);
  }
  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().catch(() => this.logger.error({ event: 'worker_unexpected_error' }))
        .finally(() => this.schedule(this.settings.expiryPollMs));
    }, delay);
  }
  async tick(): Promise<void> {
    const start = process.hrtime.bigint();
    let cursor: string | null = null;
    let allSucceeded = true;
    let maxLag = 0;
    let maxPending = 0;
    try {
      while (!this.stopped) {
        const ids: string[] = await this.db.listTenantIds(cursor);
        if (!ids.length) break;
        for (const id of ids) {
          if (this.stopped) break;
          try {
            const released = await this.expiry.releaseExpired(id);
            this.metrics.expiredReleased.inc(released.released);
            maxLag = Math.max(maxLag, released.oldestOverdueSeconds);
          } catch (error) {
            allSucceeded = false;
            this.metrics.workerErrors.inc({ stage: 'expiry' });
            this.logger.error({ event: 'worker_batch_failed', stage: 'expiry', code: safeErrorCode(error) });
          }
          try {
            const pendingAge = await this.db.withTenant(id, async client => {
              if (this.settings.paymentMode === 'simulate') await this.payments.simulatePending(client, id);
              return this.payments.oldestPendingAge(client, id);
            });
            maxPending = Math.max(maxPending, pendingAge);
          } catch (error) {
            allSucceeded = false;
            this.metrics.workerErrors.inc({ stage: 'payment' });
            this.logger.error({ event: 'worker_batch_failed', stage: 'payment', code: safeErrorCode(error) });
          }
        }
        cursor = ids[ids.length - 1];
      }
    } catch (error) {
      allSucceeded = false;
      this.metrics.workerErrors.inc({ stage: 'tenant_scan' });
      this.logger.error({ event: 'worker_batch_failed', stage: 'tenant_scan', code: safeErrorCode(error) });
    } finally {
      if (!this.stopped) {
        this.metrics.workerRuns.inc({ result: allSucceeded ? 'success' : 'error' });
        this.metrics.workerDuration.observe(Number(process.hrtime.bigint() - start) / 1e9);
        if (allSucceeded) {
          this.metrics.expiryLag.set(maxLag);
          this.metrics.pendingPaymentAge.set(maxPending);
          this.metrics.workerLastSuccess.set(Date.now() / 1000);
        }
      }
    }
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
