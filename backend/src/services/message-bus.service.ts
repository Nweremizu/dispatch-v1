import Redis from "ioredis";
import { config } from "../config/index.js";
import { logger } from "../utils/logger.js";
import { v4 as uuidv4 } from "uuid";
import { redisPubSubPublishMs, nowMs } from "../observability/metrics.js";

export interface DispatchMessage {
  id: string;
  type: string;
  payload: unknown;
  timestamp: number;
  sequence: number;
  targetUserId?: string;
  sourceServer?: string;
  correlationId?: string;
  requiresAck?: boolean;
}

export interface ServerInstance {
  serverId: string;
  connectedUsers: number;
  lastHeartbeat: number;
}

type MessageHandler = (message: DispatchMessage) => void | Promise<void>;

export class MessageBusService {
  private publisher: Redis;
  private subscriber: Redis;
  private serverId: string;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private subscribedChannels: Set<string> = new Set();
  private sequenceCounters: Map<string, number> = new Map();
  private isInitialized = false;

  private readonly CHANNELS = {
    BROADCAST: "dispatch:broadcast",
    MATCH: "dispatch:match",
    TRIP: "dispatch:trip",
    SYSTEM: "dispatch:system",
  };

  constructor() {
    this.serverId = `server-${process.pid}-${Date.now().toString(36)}`;

    this.publisher = new Redis(config.redis.url, {
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => Math.min(times * 100, 3000),
      lazyConnect: true,
    });

    this.subscriber = new Redis(config.redis.url, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });

    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    this.publisher.on("error", (err) =>
      logger.error({ err }, "Pub/Sub publisher error")
    );
    this.subscriber.on("error", (err) =>
      logger.error({ err }, "Pub/Sub subscriber error")
    );

    this.subscriber.on("message", (channel, message) => {
      this.handleMessage(channel, message);
    });

    this.subscriber.on("pmessage", (pattern, channel, message) => {
      this.handleMessage(channel, message, pattern);
    });
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    await this.publisher.connect();
    await this.subscriber.connect();

    await this.subscriber.subscribe(
      this.CHANNELS.BROADCAST,
      this.CHANNELS.MATCH,
      this.CHANNELS.TRIP,
      this.CHANNELS.SYSTEM
    );

    await this.subscriber.psubscribe("user:*");

    await this.registerServer();
    this.startHeartbeat();

    this.isInitialized = true;
    logger.info({ serverId: this.serverId }, "Message bus initialized");
  }

  private async registerServer(): Promise<void> {
    const serverInfo: ServerInstance = {
      serverId: this.serverId,
      connectedUsers: 0,
      lastHeartbeat: Date.now(),
    };

    await this.publisher.hset(
      "dispatch:servers",
      this.serverId,
      JSON.stringify(serverInfo)
    );
    await this.publisher.expire("dispatch:servers", 120);
  }

  private startHeartbeat(): void {
    setInterval(async () => {
      try {
        const serverInfo: ServerInstance = {
          serverId: this.serverId,
          connectedUsers: this.subscribedChannels.size,
          lastHeartbeat: Date.now(),
        };
        await this.publisher.hset(
          "dispatch:servers",
          this.serverId,
          JSON.stringify(serverInfo)
        );
      } catch (err) {
        logger.error({ err }, "Server heartbeat failed");
      }
    }, 30000);
  }

  private handleMessage(
    channel: string,
    rawMessage: string,
    _pattern?: string
  ): void {
    try {
      const message: DispatchMessage = JSON.parse(rawMessage);

      if (message.sourceServer === this.serverId) {
        return;
      }

      const handlers = this.handlers.get(channel) || this.handlers.get("*");
      if (handlers) {
        for (const handler of handlers) {
          try {
            handler(message);
          } catch (err) {
            logger.error(
              { err, channel, messageId: message.id },
              "Handler error"
            );
          }
        }
      }
    } catch (err) {
      logger.error({ err, channel }, "Failed to parse message");
    }
  }

  async publish(
    channel: string,
    type: string,
    payload: unknown,
    options?: {
      targetUserId?: string;
      correlationId?: string;
      requiresAck?: boolean;
    }
  ): Promise<string> {
    const sequence = this.getNextSequence(channel);

    const message: DispatchMessage = {
      id: uuidv4(),
      type,
      payload,
      timestamp: Date.now(),
      sequence,
      sourceServer: this.serverId,
      targetUserId: options?.targetUserId,
      correlationId: options?.correlationId,
      requiresAck: options?.requiresAck,
    };

    const start = nowMs();
    await this.publisher.publish(channel, JSON.stringify(message));
    redisPubSubPublishMs.labels(channel).observe(nowMs() - start);

    if (options?.requiresAck) {
      await this.storeForRedelivery(message);
    }

    logger.debug({ channel, messageId: message.id, type }, "Message published");
    return message.id;
  }

  async publishToUser(
    userId: string,
    type: string,
    payload: unknown,
    options?: {
      correlationId?: string;
      requiresAck?: boolean;
    }
  ): Promise<string> {
    return this.publish(`user:${userId}`, type, payload, {
      ...options,
      targetUserId: userId,
    });
  }

  async publishMatch(matchData: {
    tripId: string;
    userId: string;
    riderId: string;
    pickup: { lat: number; lng: number };
    distance: number;
    eta: number;
  }): Promise<void> {
    await Promise.all([
      this.publishToUser(matchData.userId, "MATCH_FOUND", matchData, {
        requiresAck: true,
      }),
      this.publishToUser(matchData.riderId, "TRIP_REQUEST", matchData, {
        requiresAck: true,
      }),
    ]);

    await this.publish(this.CHANNELS.MATCH, "MATCH_CREATED", matchData);
  }

  onMessage(channel: string, handler: MessageHandler): void {
    if (!this.handlers.has(channel)) {
      this.handlers.set(channel, new Set());
    }
    this.handlers.get(channel)!.add(handler);
  }

  offMessage(channel: string, handler: MessageHandler): void {
    this.handlers.get(channel)?.delete(handler);
  }

  async subscribeToUser(userId: string): Promise<void> {
    const channel = `user:${userId}`;
    if (!this.subscribedChannels.has(channel)) {
      this.subscribedChannels.add(channel);
      logger.debug(
        { userId, serverId: this.serverId },
        "Subscribed to user channel"
      );
    }
  }

  async unsubscribeFromUser(userId: string): Promise<void> {
    const channel = `user:${userId}`;
    this.subscribedChannels.delete(channel);
    logger.debug({ userId }, "Unsubscribed from user channel");
  }

  private getNextSequence(channel: string): number {
    const current = this.sequenceCounters.get(channel) || 0;
    const next = current + 1;
    this.sequenceCounters.set(channel, next);
    return next;
  }

  private async storeForRedelivery(message: DispatchMessage): Promise<void> {
    if (!message.targetUserId) return;

    const key = `pending:${message.targetUserId}`;
    await this.publisher.zadd(key, message.timestamp, JSON.stringify(message));
    await this.publisher.expire(key, 300);
  }

  async getPendingMessages(
    userId: string,
    lastSequence?: number
  ): Promise<DispatchMessage[]> {
    const key = `pending:${userId}`;
    const messages = await this.publisher.zrange(key, 0, -1);

    return messages
      .map((m) => JSON.parse(m) as DispatchMessage)
      .filter((m) => !lastSequence || m.sequence > lastSequence);
  }

  async acknowledgePendingMessage(
    userId: string,
    messageId: string
  ): Promise<void> {
    const key = `pending:${userId}`;
    const messages = await this.publisher.zrange(key, 0, -1);

    for (const raw of messages) {
      const msg = JSON.parse(raw) as DispatchMessage;
      if (msg.id === messageId) {
        await this.publisher.zrem(key, raw);
        break;
      }
    }
  }

  getServerId(): string {
    return this.serverId;
  }

  async getClusterStats(): Promise<{
    servers: ServerInstance[];
    totalConnections: number;
    pubsubLatencyMs: number;
  }> {
    const startTime = Date.now();
    await this.publisher.ping();
    const latency = Date.now() - startTime;

    const serverData = await this.publisher.hgetall("dispatch:servers");
    const servers = Object.values(serverData).map(
      (s) => JSON.parse(s) as ServerInstance
    );
    const totalConnections = servers.reduce(
      (sum, s) => sum + s.connectedUsers,
      0
    );

    return { servers, totalConnections, pubsubLatencyMs: latency };
  }

  async shutdown(): Promise<void> {
    await this.publisher.hdel("dispatch:servers", this.serverId);
    await this.subscriber.quit();
    await this.publisher.quit();
    logger.info({ serverId: this.serverId }, "Message bus shutdown");
  }
}

export const messageBusService = new MessageBusService();
