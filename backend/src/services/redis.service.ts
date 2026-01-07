import Redis from "ioredis";
import { config } from "../config/index.js";
import { logger } from "../utils/logger.js";
import { isWithinThreshold } from "../utils/geo.js";

export interface TelemetryData {
  riderId: string;
  latitude: number;
  longitude: number;
  timestamp: number;
  speed?: number;
  heading?: number;
  accuracy?: number;
  status?: number;
}

export interface RiderLocation {
  riderId: string;
  latitude: number;
  longitude: number;
  distance: number;
}

export class RedisService {
  private client: Redis;
  private subscriber: Redis;
  private isInitialized = false;

  constructor() {
    this.client = new Redis(config.redis.url, {
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => Math.min(times * 100, 3000),
      enableReadyCheck: true,
      lazyConnect: true,
    });

    this.subscriber = new Redis(config.redis.url, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });

    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    this.client.on("error", (err) =>
      logger.error({ err }, "Redis client error")
    );
    this.client.on("connect", () => logger.info("Redis client connected"));
    this.subscriber.on("error", (err) =>
      logger.error({ err }, "Redis subscriber error")
    );
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    await this.client.connect();
    await this.subscriber.connect();

    await this.createConsumerGroup();
    this.isInitialized = true;
    logger.info("Redis service initialized");
  }

  private async createConsumerGroup(): Promise<void> {
    const { telemetry, consumerGroup } = config.redis.streams;
    try {
      await this.client.xgroup(
        "CREATE",
        telemetry,
        consumerGroup,
        "0",
        "MKSTREAM"
      );
      logger.info(
        { stream: telemetry, group: consumerGroup },
        "Consumer group created"
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes("BUSYGROUP")) {
        logger.debug("Consumer group already exists");
      } else {
        throw err;
      }
    }
  }

  async updateRiderLocation(data: TelemetryData): Promise<boolean> {
    const { ridersKey, lastSeenKey } = config.redis.geo;
    const { spatialThresholdMeters, temporalThresholdMs, lifoTtlSeconds } =
      config.ingestion;

    const lastSeenData = await this.client.hget(lastSeenKey, data.riderId);

    if (lastSeenData) {
      const lastSeen = JSON.parse(lastSeenData);
      const timeDiff = data.timestamp - lastSeen.timestamp;

      if (timeDiff < temporalThresholdMs) {
        logger.debug(
          { riderId: data.riderId, timeDiff },
          "Temporal debounce: skipping update"
        );
        return false;
      }

      if (
        isWithinThreshold(
          lastSeen.latitude,
          lastSeen.longitude,
          data.latitude,
          data.longitude,
          spatialThresholdMeters
        )
      ) {
        await this.client.hset(
          lastSeenKey,
          data.riderId,
          JSON.stringify({ ...lastSeen, timestamp: data.timestamp })
        );
        logger.debug(
          { riderId: data.riderId },
          "Spatial debounce: only updating timestamp"
        );
        return false;
      }
    }

    const ageSeconds = (Date.now() - data.timestamp) / 1000;
    if (ageSeconds > lifoTtlSeconds) {
      logger.debug(
        { riderId: data.riderId, ageSeconds },
        "LIFO: discarding stale update"
      );
      return false;
    }

    const pipeline = this.client.pipeline();

    pipeline.geoadd(ridersKey, data.longitude, data.latitude, data.riderId);

    pipeline.hset(
      lastSeenKey,
      data.riderId,
      JSON.stringify({
        latitude: data.latitude,
        longitude: data.longitude,
        timestamp: data.timestamp,
        speed: data.speed,
        heading: data.heading,
      })
    );

    await pipeline.exec();
    return true;
  }

  async addToTelemetryStream(data: TelemetryData): Promise<string> {
    const { telemetry, trimThreshold } = config.redis.streams;

    const entryId = await this.client.xadd(
      telemetry,
      "MAXLEN",
      "~",
      trimThreshold,
      "*",
      "riderId",
      data.riderId,
      "latitude",
      data.latitude.toString(),
      "longitude",
      data.longitude.toString(),
      "timestamp",
      data.timestamp.toString(),
      "speed",
      (data.speed ?? 0).toString(),
      "heading",
      (data.heading ?? 0).toString(),
      "accuracy",
      (data.accuracy ?? 0).toString(),
      "status",
      (data.status ?? 2).toString()
    );

    return entryId as string;
  }

  async readFromStream(
    consumerName: string,
    count: number,
    blockMs: number
  ): Promise<Array<{ id: string; data: TelemetryData }>> {
    const { telemetry, consumerGroup } = config.redis.streams;

    const result = (await this.client.xreadgroup(
      "GROUP",
      consumerGroup,
      consumerName,
      "COUNT",
      count,
      "BLOCK",
      blockMs,
      "STREAMS",
      telemetry,
      ">"
    )) as [string, [string, string[]][]][] | null;

    if (!result || result.length === 0) return [];

    const [, entries] = result[0];
    return entries.map(([id, fields]) => {
      const data: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) {
        data[fields[i]] = fields[i + 1];
      }
      return {
        id,
        data: {
          riderId: data.riderId,
          latitude: parseFloat(data.latitude),
          longitude: parseFloat(data.longitude),
          timestamp: parseInt(data.timestamp, 10),
          speed: parseFloat(data.speed),
          heading: parseFloat(data.heading),
          accuracy: parseFloat(data.accuracy),
          status: parseInt(data.status, 10),
        },
      };
    });
  }

  async acknowledgeMessages(messageIds: string[]): Promise<void> {
    const { telemetry, consumerGroup } = config.redis.streams;
    if (messageIds.length === 0) return;
    await this.client.xack(telemetry, consumerGroup, ...messageIds);
  }

  async getStreamInfo(): Promise<{
    length: number;
    consumerGroups: number;
    pending: number;
  }> {
    const { telemetry, consumerGroup } = config.redis.streams;

    const info = (await this.client.xinfo("STREAM", telemetry)) as string[];
    const groupInfo = (await this.client.xinfo(
      "GROUPS",
      telemetry
    )) as unknown[][];

    const length = parseInt(info[info.indexOf("length") + 1] as string, 10);
    const group = groupInfo.find(
      (g) => (g as string[])[1] === consumerGroup
    ) as string[] | undefined;
    const pending = group
      ? parseInt(group[group.indexOf("pending") + 1] as string, 10)
      : 0;

    return {
      length,
      consumerGroups: groupInfo.length,
      pending,
    };
  }

  async findNearbyRiders(
    latitude: number,
    longitude: number,
    radiusKm: number,
    maxResults: number
  ): Promise<RiderLocation[]> {
    const { ridersKey } = config.redis.geo;

    const results = (await this.client.georadius(
      ridersKey,
      longitude,
      latitude,
      radiusKm,
      "km",
      "WITHDIST",
      "WITHCOORD",
      "ASC",
      "COUNT",
      maxResults
    )) as [string, string, [string, string]][];

    return results.map(([riderId, distance, [lng, lat]]) => ({
      riderId,
      latitude: parseFloat(lat),
      longitude: parseFloat(lng),
      distance: parseFloat(distance),
    }));
  }

  async publishMatchEvent(channel: string, data: unknown): Promise<void> {
    await this.client.publish(channel, JSON.stringify(data));
  }

  async subscribeToChannel(
    channel: string,
    handler: (data: unknown) => void
  ): Promise<void> {
    await this.subscriber.subscribe(channel);
    this.subscriber.on("message", (ch, message) => {
      if (ch === channel) {
        handler(JSON.parse(message));
      }
    });
  }

  async getMetrics(): Promise<{
    geoSetSize: number;
    streamLength: number;
    pendingMessages: number;
  }> {
    const { ridersKey } = config.redis.geo;

    const [geoSetSize, streamInfo] = await Promise.all([
      this.client.zcard(ridersKey),
      this.getStreamInfo().catch(() => ({ length: 0, pending: 0 })),
    ]);

    return {
      geoSetSize,
      streamLength: streamInfo.length,
      pendingMessages: streamInfo.pending,
    };
  }

  async shutdown(): Promise<void> {
    try {
      await this.subscriber.quit();
    } catch {
      this.subscriber.disconnect();
    }

    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }

    this.isInitialized = false;
    logger.info("Redis service shutdown complete");
  }
}

export const redisService = new RedisService();
