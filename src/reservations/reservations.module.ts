import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';
import { ExpiryService } from './expiry.service';
import { ReservationWorker } from './worker.service';
@Module({ imports: [PaymentsModule], providers: [ExpiryService, ReservationWorker], exports: [ExpiryService] })
export class ReservationsModule {}
