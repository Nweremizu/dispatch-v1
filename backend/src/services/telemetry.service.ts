import { redisService, type TelemetryData } from "./redis.service.js";
import { logger } from "../utils/logger.js";
import { config } from "../config/index.js";

export interface IngestionMetrics {
  totalReceived: number;
  totalProcessed: number;
  totalDebounced: number;
  totalStale: number;
  avgProcessingTimeMs: number;
  currentRate: number;
}

export class TelemetryService {
  private metrics: IngestionMetrics = {
    totalReceived: 0,
    totalProcessed: 0,
    totalDebounced: 0,
    totalStale: 0,
    avgProcessingTimeMs: 0,
    currentRate: 0,
  };

  private rateWindow: number[] = [];
  private processingTimes: number[] = [];
  private readonly RATE_WINDOW_SIZE = 100;
  private readonly PROCESSING_WINDOW_SIZE = 1000;

  async ingestTelemetry(data: TelemetryData): Promise<{
    accepted: boolean;
    streamId?: string;
    reason?: string;
  }> {
    const startTime = performance.now();
    this.metrics.totalReceived++;
    this.rateWindow.push(Date.now());

    if (this.rateWindow.length > this.RATE_WINDOW_SIZE) {
      this.rateWindow.shift();
    }

    try {
      const locationUpdated = await redisService.updateRiderLocation(data);

      if (!locationUpdated) {
        this.metrics.totalDebounced++;
        this.recordProcessingTime(startTime);
        return { accepted: false, reason: "debounced" };
      }

      const streamId = await redisService.addToTelemetryStream(data);
      this.metrics.totalProcessed++;
      this.recordProcessingTime(startTime);

      return { accepted: true, streamId: streamId ?? undefined };
    } catch (err) {
      logger.error(
        { err, riderId: data.riderId },
        "Telemetry ingestion failed"
      );
      throw err;
    }
  }

  async ingestBatch(updates: TelemetryData[]): Promise<{
    accepted: number;
    debounced: number;
    failed: number;
  }> {
    let accepted = 0;
    let debounced = 0;
    let failed = 0;

    const sorted = [...updates].sort((a, b) => b.timestamp - a.timestamp);

    for (const data of sorted) {
      try {
        const result = await this.ingestTelemetry(data);
        if (result.accepted) {
          accepted++;
        } else {
          debounced++;
        }
      } catch {
        failed++;
      }
    }

    return { accepted, debounced, failed };
  }

  private recordProcessingTime(startTime: number): void {
    const duration = performance.now() - startTime;
    this.processingTimes.push(duration);
    if (this.processingTimes.length > this.PROCESSING_WINDOW_SIZE) {
      this.processingTimes.shift();
    }
  }

  getMetrics(): IngestionMetrics {
    const now = Date.now();
    const windowStart = now - 1000;
    const recentUpdates = this.rateWindow.filter((t) => t > windowStart);
    this.metrics.currentRate = recentUpdates.length;

    if (this.processingTimes.length > 0) {
      this.metrics.avgProcessingTimeMs =
        this.processingTimes.reduce((a, b) => a + b, 0) /
        this.processingTimes.length;
    }

    return { ...this.metrics };
  }

  async getBackpressureStatus(): Promise<{
    streamLength: number;
    pendingMessages: number;
    isBackpressured: boolean;
    lagSeconds: number;
  }> {
    const info = await redisService.getStreamInfo();
    const lagSeconds = info.pending / Math.max(this.metrics.currentRate, 1);
    const isBackpressured = info.pending > config.ingestion.maxStreamLag;

    return {
      streamLength: info.length,
      pendingMessages: info.pending,
      isBackpressured,
      lagSeconds,
    };
  }
}

export const telemetryService = new TelemetryService();
