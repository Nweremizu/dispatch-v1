# Redis (Hot Tier)

Redis is the hot tier used for:

- GEO indexing for proximity queries
- Streams and Pub/Sub for near-real-time telemetry and dispatch signaling

## Configuration

- `redis.conf`: runtime configuration mounted into the container.

Redis runs on the internal network only and is accessed by the backend/worker via `REDIS_URL`.
