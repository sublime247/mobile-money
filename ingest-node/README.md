# ingest-node

High-throughput callback ingestion service (Node.js / Fastify) that validates webhook payloads and publishes them to Redis Streams and/or NATS JetStream.

## Backpressure & `MAX_INFLIGHT_EVENTS` Tuning

To prevent unbounded heap growth when downstream brokers (Redis / NATS) slow down or experience transient latency spikes, `ingest-node` enforces an in-flight publish guard with high/low water-mark hysteresis:

| Environment Variable | Default | Description |
| --- | --- | --- |
| `MAX_INFLIGHT_EVENTS` | `1000` | High-water mark of concurrent in-flight `/ingest` publish operations. Requests arriving once this threshold is reached are rejected with `HTTP 503 Service Unavailable` and `Retry-After: 5`. |
| `BACKPRESSURE_LOW_WATER_MARK` | `80%` of `MAX_INFLIGHT_EVENTS` | Recovery threshold. Once saturated, the service stays in backpressure mode until the in-flight count drops strictly below this value, preventing rapid 503/202 flapping. |
| `BACKPRESSURE_RETRY_AFTER_SECONDS` | `5` | Value sent in the `Retry-After` HTTP response header while saturated. |

### Sizing Guidelines

1. **Baseline memory budget**: Estimate peak payload size (e.g., `8 KB` per callback) × `MAX_INFLIGHT_EVENTS`. At `MAX_INFLIGHT_EVENTS=1000`, in-flight payload buffers stay well under `10–20 MB`.
2. **Match Redis pool capacity**: Keep `MAX_INFLIGHT_EVENTS` proportional to `REDIS_POOL_MAX` and expected broker latency (`throughput_rps × p99_publish_seconds`). For example, at `2000 req/s` and `50 ms` p99 Redis latency, ~`100` events are in flight; setting `MAX_INFLIGHT_EVENTS=500`–`1000` provides burst headroom while shedding load before OOM.
3. **Monitor Prometheus metrics**:
   - `ingest_inflight_events` — current in-flight publish count.
   - `ingest_backpressure_saturated` — `1` while shedding load, `0` when healthy.
   - `ingest_backpressure_rejections_total` — cumulative `503` responses returned due to saturation.

## Health Endpoints

- `GET /health` and `GET /healthz` — liveness & runtime telemetry (including Redis pool and backpressure stats).
- `GET /ready` — readiness check verifying Redis/NATS connectivity.
- `GET /metrics` — Prometheus metrics exposition.
