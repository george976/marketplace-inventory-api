CREATE INDEX payment_intents_pending_idx ON marketplace.payment_intents(tenant_id, created_at, order_id) WHERE status = 'PENDING';
