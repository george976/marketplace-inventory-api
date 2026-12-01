import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Database } from '../database/database.module';
import { TenantContext } from '../auth/tenant.guard';
import { CheckoutDto } from './checkout.dto';
import { PaymentService } from '../payments/payments.module';
import { MetricsService } from '../monitoring/metrics.service';

type Outcome = { status: number; body: Record<string, unknown>; replayed?: boolean };
type IdempotencyRow = { request_hash: string; status_code: number | null; response: Record<string, unknown> | null };
type ReservationRow = { id: string; status: string; amount: string; currency: string };

function rejected(status: number, message: string): Outcome {
  return { status, body: { statusCode: status, message } };
}
@Injectable()
export class OrdersService {
  constructor(private readonly db: Database, private readonly payments: PaymentService, private readonly metrics: MetricsService) {}
  async checkout(ctx: TenantContext, key: string, dto: CheckoutDto): Promise<Outcome> {
    const reservationId = dto.reservationId.toLowerCase();
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ reservationId, amount: dto.amount })).digest('hex');
    const outcome = await this.db.withTenant<Outcome>(ctx.tenantId, async client => {
      // INSERT takes a unique-index lock. Concurrent retries wait for the
      // winning transaction to commit or roll back, across API replicas.
      const claimed = await client.query(
        `INSERT INTO marketplace.idempotency(tenant_id,user_id,key,request_hash)
         VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,user_id,key) DO NOTHING RETURNING key`,
        [ctx.tenantId, ctx.userId, key, requestHash],
      );
      if (!claimed.rowCount) {
        const result = await client.query<IdempotencyRow>(
          `SELECT request_hash,status_code,response FROM marketplace.idempotency
           WHERE tenant_id=$1 AND user_id=$2 AND key=$3`, [ctx.tenantId, ctx.userId, key],
        );
        const prior = result.rows[0];
        if (!prior || prior.status_code === null || prior.response === null) throw new Error('Incomplete idempotency record');
        if (prior.request_hash !== requestHash) return rejected(409, 'Idempotency-Key was already used with a different payload');
        return { status: prior.status_code, body: prior.response, replayed: true };
      }

      // Persist both success and deterministic business errors. Unexpected
      // errors roll back the entire claim, stock transition, order and payment.
      const complete = async (outcome: Outcome): Promise<Outcome> => {
        await client.query(
          `UPDATE marketplace.idempotency SET status_code=$4,response=$5::jsonb
           WHERE tenant_id=$1 AND user_id=$2 AND key=$3`,
          [ctx.tenantId, ctx.userId, key, outcome.status, JSON.stringify(outcome.body)],
        );
        return outcome;
      };
      const locked = await client.query<ReservationRow>(
        `SELECT id,status,amount,currency FROM marketplace.reservations
         WHERE tenant_id=$1 AND id=$2 AND user_id=$3 FOR UPDATE`,
        [ctx.tenantId, reservationId, ctx.userId],
      );
      const reservation = locked.rows[0];
      if (!reservation) return complete(rejected(404, 'Reservation not found'));
      if (reservation.status !== 'HELD') return complete(rejected(409, 'Reservation is expired or already checked out'));
      if (Number(reservation.amount) !== dto.amount) return complete(rejected(422, 'Amount does not match server-side reserved price'));
      // Evaluate expiry with the database wall clock AFTER obtaining the lock.
      // A worker or a second checkout cannot transition this row concurrently.
      const consumed = await client.query(
        `UPDATE marketplace.reservations SET status='CHECKED_OUT'
         WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND status='HELD'
           AND expires_at > clock_timestamp() RETURNING id`,
        [ctx.tenantId, reservationId, ctx.userId],
      );
      if (!consumed.rowCount) return complete(rejected(409, 'Reservation has expired'));

      const orderId = randomUUID();
      const order = await client.query<{created_at: Date}>(
        `INSERT INTO marketplace.orders(tenant_id,id,reservation_id,user_id,amount,currency)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING created_at`,
        [ctx.tenantId, orderId, reservationId, ctx.userId, dto.amount, reservation.currency],
      );
      await this.payments.enqueue(client, ctx.tenantId, orderId, dto.amount, reservation.currency);
      return complete({ status: 201, body: {
        orderId, reservationId, amount: dto.amount, currency: reservation.currency,
        status: 'PENDING_PAYMENT', paymentStatus: 'PENDING',
        createdAt: order.rows[0].created_at.toISOString(),
      }});
    });
    // Count only committed results; the metadata never enters the HTTP body.
    this.metrics.checkoutEvents.inc({ result: outcome.replayed ? 'replayed' : outcome.status === 201 ? 'created' : 'rejected' });
    return outcome;
  }
}
