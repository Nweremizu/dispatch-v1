export const config = {
  server: {
    port: parseInt(process.env.PORT || "3000", 10),
    host: process.env.HOST || "0.0.0.0",
  },

  redis: {
    url: process.env.REDIS_URL || "redis://localhost:6379",
    geoKey: "riders:locations",
    streamKey: "telemetry:stream",
    consumerGroup: "telemetry-workers",

    // Back-compat for services that expect nested config.
    geo: {
      ridersKey: "riders:locations",
      lastSeenKey: "riders:last_seen",
    },
    streams: {
      telemetry: "telemetry:stream",
      consumerGroup: "telemetry-workers",
      // Stream trim thresholds are handled via XADD MAXLEN ~
      trimThreshold: parseInt(
        process.env.STREAM_TRIM_THRESHOLD ||
          process.env.STREAM_MAX_LEN ||
          "100000",
        10
      ),
      maxLen: parseInt(process.env.STREAM_MAX_LEN || "100000", 10),
    },
  },

  postgres: {
    connectionString:
      process.env.DATABASE_URL ||
      "postgresql://dispatch:dispatch@localhost:5432/dispatch",
    poolSize: parseInt(process.env.DB_POOL_SIZE || "20", 10),
  },

  // Back-compat for services that still reference config.database.*
  database: {
    url:
      process.env.DATABASE_URL ||
      "postgresql://dispatch:dispatch@localhost:5432/dispatch",
    pool: {
      min: parseInt(process.env.DB_POOL_MIN || "2", 10),
      max: parseInt(process.env.DB_POOL_SIZE || "20", 10),
    },
  },

  ingestion: {
    spatialThresholdMeters: parseFloat(process.env.SPATIAL_THRESHOLD || "5"),
    temporalThresholdMs: parseInt(process.env.TEMPORAL_THRESHOLD || "2000", 10),
    batchSize: parseInt(process.env.BATCH_SIZE || "500", 10),
    batchIntervalMs: parseInt(process.env.BATCH_INTERVAL || "100", 10),
    streamMaxLen: parseInt(process.env.STREAM_MAX_LEN || "100000", 10),
    lifoThresholdMs: parseInt(process.env.LIFO_THRESHOLD || "30000", 10),

    // Used by Redis LIFO/staleness filtering.
    lifoTtlSeconds: parseInt(process.env.LIFO_TTL_SECONDS || "60", 10),

    // Used by backpressure logic in telemetry service.
    maxStreamLag: parseInt(process.env.MAX_STREAM_LAG || "5000", 10),
  },

  websocket: {
    heartbeatIntervalMs: parseInt(
      process.env.WS_HEARTBEAT_INTERVAL || "30000",
      10
    ),
    zombieTimeoutMs: parseInt(
      process.env.WS_ZOMBIE_TIMEOUT ||
        process.env.WS_HEARTBEAT_TIMEOUT ||
        "60000",
      10
    ),
    authTimeoutMs: parseInt(process.env.WS_AUTH_TIMEOUT || "10000", 10),
    maxConnectionsPerServer: parseInt(
      process.env.WS_MAX_CONNECTIONS || "5000",
      10
    ),

    // Used by Fastify bodyLimit and @fastify/websocket maxPayload.
    maxPayloadSize: parseInt(process.env.WS_MAX_PAYLOAD_SIZE || "1048576", 10),
  },

  messaging: {
    pendingMessageTTL: parseInt(process.env.PENDING_MSG_TTL || "300", 10),
    serverHeartbeatIntervalMs: parseInt(
      process.env.SERVER_HEARTBEAT_INTERVAL || "5000",
      10
    ),
    serverTTL: parseInt(process.env.SERVER_TTL || "30", 10),
    maxPendingPerUser: parseInt(process.env.MAX_PENDING_PER_USER || "100", 10),
  },

  matching: {
    defaultRadiusKm: parseFloat(process.env.DEFAULT_RADIUS_KM || "5"),
    maxRadiusKm: parseFloat(process.env.MAX_RADIUS_KM || "50"),
    maxCandidates: parseInt(process.env.MAX_CANDIDATES || "10", 10),
    timeoutMs: parseInt(process.env.MATCH_TIMEOUT || "30000", 10),
    useRedisGeoCandidates:
      (process.env.MATCH_USE_REDIS_GEO || "true") !== "false",
  },

  logging: {
    level: process.env.LOG_LEVEL || "info",
    pretty: process.env.NODE_ENV !== "production",
  },
} as const;

export type Config = typeof config;
