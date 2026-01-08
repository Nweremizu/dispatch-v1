# Dispatch V1

Dispatch V1 is a geo-spatial dispatch engine (Uber-for-logistics style) designed for high concurrency and low-latency matching.

## Repository map

- Backend service: [backend/README.md](backend/README.md)
- Gateway routing: [nginx/README.md](nginx/README.md)
- Redis hot tier: [redis/README.md](redis/README.md)
- Postgres/PostGIS cold tier: [postgres/README.md](postgres/README.md)
- Load generator: [simulator/README.md](simulator/README.md)
- Metrics stack: [observability/README.md](observability/README.md)
- Protobuf schema: [proto/README.md](proto/README.md)
- UI mimic: [frontend/README.md](frontend/README.md)
- Architecture diagrams: [docs/architecture.md](docs/architecture.md)

## Architecture

Detailed diagrams (Eraser placeholders + Mermaid sources): [docs/architecture.md](docs/architecture.md)

```text
Public:  Simulator  -->  Gateway (NGINX)  -->  Internal: Backend <-> Redis <-> Worker <-> PostGIS
                                  |\
                                  | \--> /ws (WebSocket)
                                  \----> /api, /metrics, /telemetry (HTTP)
```

## End-to-end trace (one request)

This is a practical checklist to confirm requests flow through the system and show up in logs/metrics.

1. Hit the gateway health endpoint:

    - `<http://localhost:3000/health>` should return `200`.

2. Confirm the backend is reachable through the gateway:

    - `<http://localhost:3000/ready>` should return `200`.
    - `<http://localhost:3000/metrics>` should return Prometheus-formatted text.

3. Watch logs while generating traffic:

    ```bash
    docker compose logs -f gateway
    docker compose logs -f backend
    ```

4. Generate traffic (simulator):

    ```bash
    docker compose --profile simulator up -d --scale simulator=1
    ```

5. Validate signals:

    - **Gateway**: should show requests for `/api`, `/ws`, `/telemetry`.
    - **Backend**: should show session/telemetry activity.
    - **Prometheus**: check Targets are `up` at `<http://localhost:9090/targets>`.
    - **Grafana** (optional): open `<http://localhost:3005>` and query Prometheus metrics.

## Quick start

```bash
cp .env.example .env

# Core services (gateway + backend + redis + postgres + worker)
docker compose up -d

# Load generator
docker compose --profile simulator up -d
docker compose --profile simulator up -d --scale simulator=10

# Metrics (Prometheus + Grafana)
docker compose --profile observability up -d

# Simple UI (static)
docker compose --profile ui up -d
```

## Local URLs

| Component | URL |
| --- | --- |
| Gateway | <http://localhost:3000> |
| Gateway health | <http://localhost:3000/health> |
| Backend metrics (via gateway) | <http://localhost:3000/metrics> |
| Prometheus (profile: observability) | <http://localhost:9090> |
| Grafana (profile: observability) | <http://localhost:3005> |
| Redis UI (profile: dev) | <http://localhost:8081> |
| UI mimic (profile: ui) | <http://localhost:3006> |

