# Backend

Node.js service that handles:

- HTTP API requests (via gateway `/api`)
- WebSocket sessions (via gateway `/ws`)
- Matching pipeline (spatial pruning + scoring + batching)
- Prometheus metrics endpoint (`/metrics`)

## Entrypoints (through the gateway)

- `GET /health` (served by the gateway)
- `GET /ready` (backend readiness)
- `GET /metrics` (Prometheus exposition format)
- `WS /ws` (WebSocket)
- `POST /telemetry` (binary telemetry ingest)
- `GET /api/...` (REST API)

## Running

From the repo root:

```bash
docker compose up -d
```

## Benchmark

The matching benchmark runs as a one-shot container:

```bash
docker compose --profile bench up --build bench-matching
```

## Environment variables

The compose file injects the main configuration; common knobs include:

- `REDIS_URL`
- `DATABASE_URL`
- `MATCH_RADIUS_KM`
- `WS_HEARTBEAT_INTERVAL`, `WS_HEARTBEAT_TIMEOUT`

See `docker-compose.yml` for the authoritative list.
