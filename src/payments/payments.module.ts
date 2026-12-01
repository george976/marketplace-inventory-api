import { Injectable, Module } from '@nestjs/common';
import { PoolClient } from 'pg';

@Injectable()
export class PaymentService {
  // Transactional outbox: one command per unique order. The order ID is the
  // permanent provider idempotency key, independent of mobile retry keys.
  async enqueue(client: PoolClient, tenantId: string, orderId: string, amount: number, currency: string) {
    await client.query(
      `INSERT INTO marketplace.payment_intents
       (tenant_id,order_id,provider_key,amount,currency,status)
       VALUES ($1,$2,$2,$3,$4,'PENDING')`, [tenantId, orderId, amount, currency],
    );
  }
  // Indexed oldest pending payment probe; the worker aggregates this across
  // tenants into a single non-sensitive monitoring gauge.
  async oldestPendingAge(client: PoolClient, tenantId: string): Promise<number> {
    const { rows } = await client.query<{ seconds: string }>(
      `SELECT COALESCE((SELECT GREATEST(0, EXTRACT(EPOCH FROM statement_timestamp() - created_at))
        FROM marketplace.payment_intents WHERE tenant_id=$1 AND status='PENDING'
        ORDER BY created_at,order_id LIMIT 1), 0) AS seconds`, [tenantId],
    );
    return Number(rows[0].seconds);
  }
  // Local-only simulator. Atomic DB change, no real money is moved.
  async simulatePending(client: PoolClient, tenantId: string): Promise<void> {
    await client.query(
      `WITH picked AS (
         SELECT order_id FROM marketplace.payment_intents
         WHERE tenant_id=$1 AND status='PENDING' ORDER BY created_at,order_id
         LIMIT 100 FOR UPDATE SKIP LOCKED
       )
       UPDATE marketplace.payment_intents p
       SET status='SIMULATED', processed_at=clock_timestamp()
       FROM picked WHERE p.tenant_id=$1 AND p.order_id=picked.order_id AND p.status='PENDING'`,
      [tenantId],
    );
  }
}
@Module({ providers: [PaymentService], exports: [PaymentService] })
export class PaymentsModule {}
