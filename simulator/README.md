# Simulator

The simulator is a load generator that creates rider sessions and emits periodic GPS/telemetry.

## Run

```bash
docker compose --profile simulator up -d

# Scale to increase concurrent riders
docker compose --profile simulator up -d --scale simulator=10
```

## Configuration

Simulator behavior is driven by environment variables in `docker-compose.yml` (for example `RIDERS_PER_INSTANCE` and GPS bounds).
