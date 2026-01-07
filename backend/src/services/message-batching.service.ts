import { WebSocket } from "ws";
import { logger } from "../utils/logger.js";
import { config } from "../config/index.js";

interface QueuedMessage {
  type: string;
  payload: unknown;
  priority: "high" | "normal" | "low";
  timestamp: number;
}

interface ClientBatcher {
  queue: QueuedMessage[];
  timer: NodeJS.Timeout | null;
  lastFlush: number;
  messagesSent: number;
  bytesSent: number;
}

interface LocationAggregation {
  riderId: string;
  lat: number;
  lng: number;
  timestamp: number;
  heading?: number;
  speed?: number;
}

export class MessageBatchingService {
  private clientBatchers = new Map<string, ClientBatcher>();
  private locationAggregations = new Map<
    string,
    Map<string, LocationAggregation>
  >();

  private readonly BATCH_INTERVAL_MS = config.ingestion.batchIntervalMs || 100;
  private readonly MAX_BATCH_SIZE = 50;
  private readonly LOCATION_AGGREGATION_RADIUS_M = 100;
  private readonly RATE_LIMIT_MESSAGES_PER_SEC = 20;

  private rateLimitWindows = new Map<
    string,
    { count: number; windowStart: number }
  >();

  registerClient(connectionId: string): void {
    if (this.clientBatchers.has(connectionId)) return;

    this.clientBatchers.set(connectionId, {
      queue: [],
      timer: null,
      lastFlush: Date.now(),
      messagesSent: 0,
      bytesSent: 0,
    });

    this.rateLimitWindows.set(connectionId, {
      count: 0,
      windowStart: Date.now(),
    });
  }

  unregisterClient(connectionId: string): void {
    const batcher = this.clientBatchers.get(connectionId);
    if (batcher?.timer) {
      clearTimeout(batcher.timer);
    }
    this.clientBatchers.delete(connectionId);
    this.rateLimitWindows.delete(connectionId);
  }

  queueMessage(
    connectionId: string,
    type: string,
    payload: unknown,
    priority: "high" | "normal" | "low" = "normal"
  ): void {
    const batcher = this.clientBatchers.get(connectionId);
    if (!batcher) {
      logger.warn(
        { connectionId },
        "Attempted to queue message for unregistered client"
      );
      return;
    }

    const message: QueuedMessage = {
      type,
      payload,
      priority,
      timestamp: Date.now(),
    };

    if (priority === "high") {
      batcher.queue.unshift(message);
    } else {
      batcher.queue.push(message);
    }

    if (batcher.queue.length >= this.MAX_BATCH_SIZE) {
      this.scheduleFlush(connectionId, 0);
    } else if (!batcher.timer) {
      this.scheduleFlush(connectionId, this.BATCH_INTERVAL_MS);
    }
  }

  private scheduleFlush(connectionId: string, delayMs: number): void {
    const batcher = this.clientBatchers.get(connectionId);
    if (!batcher) return;

    if (batcher.timer) {
      clearTimeout(batcher.timer);
    }

    batcher.timer = setTimeout(() => {
      this.flush(connectionId);
    }, delayMs);
  }

  flush(connectionId: string): QueuedMessage[] | null {
    const batcher = this.clientBatchers.get(connectionId);
    if (!batcher || batcher.queue.length === 0) return null;

    if (batcher.timer) {
      clearTimeout(batcher.timer);
      batcher.timer = null;
    }

    const messages = [...batcher.queue];
    batcher.queue = [];
    batcher.lastFlush = Date.now();
    batcher.messagesSent += messages.length;

    messages.sort((a, b) => {
      const priorityOrder = { high: 0, normal: 1, low: 2 };
      return priorityOrder[a.priority] - priorityOrder[b.priority];
    });

    return messages;
  }

  sendBatch(ws: WebSocket, connectionId: string): boolean {
    if (!this.checkRateLimit(connectionId)) {
      logger.warn({ connectionId }, "Rate limit exceeded, dropping batch");
      const batcher = this.clientBatchers.get(connectionId);
      if (batcher) {
        batcher.queue = batcher.queue.filter((m) => m.priority === "high");
      }
      return false;
    }

    const messages = this.flush(connectionId);
    if (!messages || messages.length === 0) return true;

    const batch = {
      type: "batch",
      messages,
      count: messages.length,
      timestamp: Date.now(),
    };

    const payload = JSON.stringify(batch);
    const batcher = this.clientBatchers.get(connectionId);
    if (batcher) {
      batcher.bytesSent += payload.length;
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
      return true;
    }

    return false;
  }

  private checkRateLimit(connectionId: string): boolean {
    const window = this.rateLimitWindows.get(connectionId);
    if (!window) return true;

    const now = Date.now();
    if (now - window.windowStart > 1000) {
      window.count = 1;
      window.windowStart = now;
      return true;
    }

    window.count++;
    return window.count <= this.RATE_LIMIT_MESSAGES_PER_SEC;
  }

  aggregateLocationUpdates(
    viewerId: string,
    updates: LocationAggregation[]
  ): LocationAggregation[] {
    if (!this.locationAggregations.has(viewerId)) {
      this.locationAggregations.set(viewerId, new Map());
    }

    const viewerAggregations = this.locationAggregations.get(viewerId)!;

    for (const update of updates) {
      const existing = viewerAggregations.get(update.riderId);

      if (!existing || update.timestamp > existing.timestamp) {
        viewerAggregations.set(update.riderId, update);
      }
    }

    const aggregated = Array.from(viewerAggregations.values());

    viewerAggregations.clear();

    return this.spatiallyAggregate(aggregated);
  }

  private spatiallyAggregate(
    locations: LocationAggregation[]
  ): LocationAggregation[] {
    if (locations.length <= 10) return locations;

    const clusters: LocationAggregation[][] = [];

    for (const loc of locations) {
      let addedToCluster = false;

      for (const cluster of clusters) {
        const centroid = this.calculateCentroid(cluster);
        const distance = this.haversineDistance(
          loc.lat,
          loc.lng,
          centroid.lat,
          centroid.lng
        );

        if (distance <= this.LOCATION_AGGREGATION_RADIUS_M) {
          cluster.push(loc);
          addedToCluster = true;
          break;
        }
      }

      if (!addedToCluster) {
        clusters.push([loc]);
      }
    }

    return clusters.map((cluster) => {
      if (cluster.length === 1) return cluster[0];

      const mostRecent = cluster.reduce((a, b) =>
        a.timestamp > b.timestamp ? a : b
      );
      return mostRecent;
    });
  }

  private calculateCentroid(locations: LocationAggregation[]): {
    lat: number;
    lng: number;
  } {
    const sum = locations.reduce(
      (acc, loc) => ({ lat: acc.lat + loc.lat, lng: acc.lng + loc.lng }),
      { lat: 0, lng: 0 }
    );
    return {
      lat: sum.lat / locations.length,
      lng: sum.lng / locations.length,
    };
  }

  private haversineDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ): number {
    const R = 6371000;
    const dLat = this.toRad(lat2 - lat1);
    const dLon = this.toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.toRad(lat1)) *
        Math.cos(this.toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  private toRad(deg: number): number {
    return deg * (Math.PI / 180);
  }

  getClientStats(connectionId: string): {
    queueLength: number;
    messagesSent: number;
    bytesSent: number;
    lastFlush: number;
  } | null {
    const batcher = this.clientBatchers.get(connectionId);
    if (!batcher) return null;

    return {
      queueLength: batcher.queue.length,
      messagesSent: batcher.messagesSent,
      bytesSent: batcher.bytesSent,
      lastFlush: batcher.lastFlush,
    };
  }

  getGlobalStats(): {
    totalClients: number;
    totalQueuedMessages: number;
    totalMessagesSent: number;
    totalBytesSent: number;
  } {
    let totalQueuedMessages = 0;
    let totalMessagesSent = 0;
    let totalBytesSent = 0;

    for (const batcher of this.clientBatchers.values()) {
      totalQueuedMessages += batcher.queue.length;
      totalMessagesSent += batcher.messagesSent;
      totalBytesSent += batcher.bytesSent;
    }

    return {
      totalClients: this.clientBatchers.size,
      totalQueuedMessages,
      totalMessagesSent,
      totalBytesSent,
    };
  }

  shutdown(): void {
    for (const [, batcher] of this.clientBatchers) {
      if (batcher.timer) {
        clearTimeout(batcher.timer);
      }
    }
    this.clientBatchers.clear();
    this.locationAggregations.clear();
    this.rateLimitWindows.clear();
    logger.info("Message batching service shutdown");
  }
}

export const messageBatchingService = new MessageBatchingService();
