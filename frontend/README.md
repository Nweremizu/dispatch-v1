# UI Mimic

This is a minimal static frontend used to exercise the Dispatch V1 gateway and backend.

## Run

```bash
docker compose --profile ui up -d
```

Then open:

- UI: <http://localhost:3006>
- Gateway: <http://localhost:3000>

## What it tests

- HTTP: `/health`, `/ready`, `/metrics`, `/api/telemetry`, `/api/telemetry/batch`
- WebSocket: connect to `/ws`, send `auth`, `location`, `heartbeat`, and other message types
