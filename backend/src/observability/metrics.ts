import client from "prom-client";

export const registry = new client.Registry();

client.collectDefaultMetrics({
  register: registry,
  prefix: "dispatch_",
});

export const wsConnectionsGauge = new client.Gauge({
  name: "dispatch_ws_connections",
  help: "Active WebSocket connections on this instance",
  registers: [registry],
});

export const matchLatencyMs = new client.Histogram({
  name: "dispatch_match_latency_ms",
  help: "Matching request latency in milliseconds",
  labelNames: ["mode"] as const,
  buckets: [1, 2, 5, 10, 25, 50, 100, 200, 400, 800, 1500],
  registers: [registry],
});

export const matchSegmentMs = new client.Histogram({
  name: "dispatch_match_segment_ms",
  help: "Segmented timing for match pipeline steps in milliseconds",
  labelNames: ["segment"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 200, 400],
  registers: [registry],
});

export const redisPubSubPublishMs = new client.Histogram({
  name: "dispatch_redis_pubsub_publish_latency_ms",
  help: "Redis Pub/Sub publish latency in milliseconds",
  labelNames: ["channel"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50],
  registers: [registry],
});

export function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export async function timeAsync<T>(
  fn: () => Promise<T>
): Promise<{ value: T; ms: number }> {
  const start = nowMs();
  const value = await fn();
  return { value, ms: nowMs() - start };
}
