import { Global, Module } from '@nestjs/common';
import { MetricsService } from './metrics.service';
import { OpsServer } from './ops.service';

@Global()
@Module({ providers: [MetricsService, OpsServer], exports: [MetricsService, OpsServer] })
export class MonitoringModule {}
