# Rate limiting and operational monitoring

## Distributed quotas

Both POST routes use the global authenticated tenant context followed by a method-level Redis rate-limit guard. A single atomic Lua invocation reads the tenant aggregate counter and customer counter, checks both thresholds, and increments both only when neither is exhausted. Each key expires at the end of its own fixed window starting from the first allowed request. Denials do not renew the TTL. Tenant and customer keys are separate per route.

Default configuration (shared by all API replicas):

| Variable | Default | Meaning |
|---|---:|---|
| RATE_LIMIT_PREFIX | marketplace:rl:v1 | Application/environment key namespace |
| RATE_LIMIT_WINDOW_MS | 60000 | Window length, milliseconds |
| RESERVE_USER_LIMIT | 30 | Reserve requests per tenant/customer/window |
| RESERVE_TENANT_LIMIT | 3000 | Total reserve requests per tenant/window |
| CHECKOUT_USER_LIMIT | 60 | Checkout requests per tenant/customer/window |
| CHECKOUT_TENANT_LIMIT | 6000 | Total checkout requests per tenant/window |

Change the environment consistently on all replicas and restart them. Existing counters naturally expire. Fixed windows can permit a burst near the boundary; use a token bucket or rolling window if the business needs stricter pacing. Rate limiting is not an inventory quota: a customer can still try to hold a large quantity within allowed request frequency. Apply item/customer quantity or active-hold caps according to your business rules.

**Failure mode:** Redis command timeouts or disconnections return HTTP 503 and Retry-After: 1, rather than permitting uncontrolled stock mutations. Rejected limit checks return HTTP 429 and an integer Retry-After in seconds. Checkout retries within quota return their originally committed response; over-limit retries must back off, then retry the same idempotency key. Redis usage does not replace PostgreSQL locks or durable idempotency.

All authenticated attempts, including requests with invalid DTOs and out-of-stock attempts, use quota. Missing/invalid authentication fails at the global tenant guard first. Protect the public edge with IP-based/pre-authentication throttling (trusted reverse proxy), connection/request-body limits and WAF policies; this authenticated limiter is not a full DDoS defense.

## Operations endpoints

The default listener is `OPS_HOST=127.0.0.1`, `OPS_PORT=3001`. Docker binds it to the container network (0.0.0.0), publishing it only on host loopback. Do not route this separate listener through public ingress. Apply private network policies/firewalls and authenticate/authorize metrics access at the infrastructure boundary when deployed. It does not expose tenant or order-specific data.

- **/health/live** — process responds, even if PostgreSQL or Redis is down. Use for liveness.
- **/health/ready** — bounded-time PostgreSQL and Redis probes, HTTP 200 if both work, 503 otherwise. Use for readiness, not restart-on-dependency-outage.
- **/metrics** — Prometheus exposition format, includes dependency state even when dependencies are unavailable; scrape time refreshes dependency and pool gauges.

Worker scan freshness and backlog are separate signals; a delayed worker is not a reason to stop serving valid checkout traffic. Readiness is not a full proof of business correctness or payment-provider health.

## Metrics

Metrics are process-local counters/gauges; aggregate across all replicas using Prometheus. No labels contain tenant/customer IDs, tokens, raw URLs or idempotency keys. Route labels are bounded to the two business routes and `other`.

| Metric | What it tells you |
|---|---|
| marketplace_http_requests_total | Rate by route, method, status (including 409, 429, 503 and aborted 499) |
| marketplace_http_request_duration_seconds | Request latency histogram |
| marketplace_http_in_flight_requests | Active requests |
| marketplace_rate_limit_decisions_total | Allowed, rejected or unavailable, by route and bounded scope |
| marketplace_checkout_events_total | Committed created/replayed/rejected outcomes |
| marketplace_reservations_released_total | Expired holds restored (number of reservations, not units) |
| marketplace_expiry_oldest_overdue_seconds | Oldest overdue hold remaining, observed across a complete worker scan |
| marketplace_payment_oldest_pending_seconds | Oldest pending payment intent, observed across a complete worker scan |
| marketplace_worker_last_success_timestamp_seconds | Last fully successful worker scan; zero until first success |
| marketplace_worker_runs_total | Worker success/error count |
| marketplace_worker_errors_total | Errors by stage (expiry, payment, tenant_scan) |
| marketplace_worker_duration_seconds | Full scan duration histogram |
| marketplace_worker_enabled | Whether this process performs worker scans |
| marketplace_dependency_ready | PostgreSQL and Redis, 1 up / 0 down |
| marketplace_postgres_pool_connections | Total, idle and waiting counts |
| marketplace_node_* | Standard Node.js runtime and process metrics |

Lag gauges are a sampled observation, not a globally consistent inventory snapshot; concurrent workers can finish other batches after measurement. Use freshness alongside lag. The payment simulator remains local-only; pending age monitors intents, not successful external settlements.

## Prometheus UI and alerting

From the project directory:

```sh
docker compose --profile monitoring up --build -d
```

Open http://localhost:9090. The local config scrapes the Compose API service on port 3001. For multi-replica production, configure service discovery to scrape **each replica individually**; the local static Compose target is intended for a single API container.

Try these queries (Graph/Expression browser):

```promql
# Requests per second by status and route
sum by (route, status) (rate(marketplace_http_requests_total[5m]))

# Stock conflicts per second
sum(rate(marketplace_http_requests_total{route="/cart/reserve",status="409"}[5m]))

# Rate-limited requests per second
sum by (route, scope) (rate(marketplace_rate_limit_decisions_total{decision="rejected"}[5m]))

# p95 latency
histogram_quantile(0.95, sum by (le, route) (rate(marketplace_http_request_duration_seconds_bucket[5m])))

# Checkout replay rate
sum(rate(marketplace_checkout_events_total{result="replayed"}[5m]))

# Worker lag, pending payment age and dependency state
max(marketplace_expiry_oldest_overdue_seconds)
max(marketplace_payment_oldest_pending_seconds)
marketplace_dependency_ready
```

The included alert rules cover target/dependency down, high 5xx ratio, p95 latency, stale worker, overdue reservations, pending payments, rate limiter outages, sustained throttling and pool queuing. Initial thresholds are examples; tune to your measured SLOs. The local Prometheus instance displays alerts in its UI, but **does not deliver external notifications**. For production configure Alertmanager (email/on-call notification destinations), alert routing, and TLS/authentication. Install Prometheus on an independent monitoring platform so it can detect a full application/host outage.

## Structured logs

Use `docker compose logs -f api`. Nest initializes a JSON logger. Response header X-Request-Id is generated by the server and matches the request log. Logs include known route, method, status, duration and correlation ID; unexpected errors are reported with a sanitized error code. Worker logs identify the failed stage, without customer/tenant IDs or query parameters. The API does not expose raw PostgreSQL error detail to clients. Forward logs to your organization's log collector, with access controls, retention and redaction. Add a dedicated audit trail and distributed tracing before a large production launch.

## Production deployment checklist

- Use a privately reachable authenticated Redis endpoint, TLS via `rediss://`, noeviction, capacity alerts, and HA. Configure sane maximum memory and quotas; monitor timeouts/evictions. The bundled client uses a single Redis endpoint (standalone or managed primary), not a cluster-aware client.
- Keep PostgreSQL the sole stock/order consistency boundary. Configure pool size across replicas, manage migrations and backups, and set TLS/secret policies.
- Restrict the operations listener and Prometheus/Alertmanager to authorized operational networks. Do not publish them on the public marketplace domain.
- Tune limits and alerts via load tests. Monitor degraded dependencies and failed worker sweeps; never classify DB lock timeouts as out-of-stock.
- Connect a real payment provider and implement settlement, webhook deduplication, reconciliation, and compensation on payment failures before accepting money. That is not part of the rate-limiting/monitoring update.
