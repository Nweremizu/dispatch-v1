# Observability

This repo ships an optional `observability` compose profile that brings up:

- Prometheus (scrapes backend `/metrics`)
- Grafana (pre-provisioned Prometheus datasource)

## Run

```bash
docker compose --profile observability up -d
```

## URLs

- Prometheus: <http://localhost:9090>
- Grafana: <http://localhost:3005> (default login: `admin` / `admin`)

## Files

- `prometheus.yml`: scrape configuration
- `grafana/provisioning/datasources/datasource.yml`: datasource provisioning
