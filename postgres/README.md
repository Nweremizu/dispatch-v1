# Postgres/PostGIS (Cold Tier)

Postgres/PostGIS is the cold tier used for durable storage:

- Trip records and historical telemetry
- Spatial queries and indexes (GiST)

## Initialization

These files are mounted into the container and run on first init:

- `init.sql`: schema/bootstrap
- `indexes.sql`: spatial and performance indexes
