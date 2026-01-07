import { config } from "../config/index.js";
import { logger } from "../utils/logger.js";
import { redisService } from "../services/redis.service.js";
import { databaseService } from "../services/database.service.js";

interface BatchMetrics {
  totalBatches: number;
  totalRecords: number;
  avgBatchSize: number;
  avgInsertTimeMs: number;
  failedBatches: number;
}

class BatchWorker {
  private consumerName: string;
  private isRunning = false;
  private metrics: BatchMetrics = {
    totalBatches: 0,
    totalRecords: 0,
    avgBatchSize: 0,
    avgInsertTimeMs: 0,
    failedBatches: 0,
  };

  constructor() {
    this.consumerName = `worker-${process.pid}-${Date.now().toString(36)}`;
  }

  async start(): Promise<void> {
    logger.info({ consumerName: this.consumerName }, "Batch worker starting");

    await redisService.initialize();
    await databaseService.initialize();

    this.isRunning = true;
    this.processLoop();
  }

  async stop(): Promise<void> {
    logger.info("Batch worker stopping");
    this.isRunning = false;
  }

  private async processLoop(): Promise<void> {
    const { batchSize, batchIntervalMs } = config.ingestion;

    while (this.isRunning) {
      try {
        const entries = await redisService.readFromStream(
          this.consumerName,
          batchSize,
          batchIntervalMs
        );

        if (entries.length === 0) {
          continue;
        }

        logger.debug({ count: entries.length }, "Processing batch from stream");

        const { inserted, duration } =
          await databaseService.batchInsertLocationHistory(entries);

        const messageIds = entries.map((e) => e.id);
        await redisService.acknowledgeMessages(messageIds);

        this.updateMetrics(entries.length, duration);

        logger.info(
          {
            batchSize: entries.length,
            inserted,
            durationMs: duration,
            avgInsertTime: this.metrics.avgInsertTimeMs.toFixed(2),
          },
          "Batch processed successfully"
        );
      } catch (err) {
        this.metrics.failedBatches++;
        logger.error({ err }, "Batch processing failed");
        await this.sleep(1000);
      }
    }
  }

  private updateMetrics(batchSize: number, insertTimeMs: number): void {
    this.metrics.totalBatches++;
    this.metrics.totalRecords += batchSize;
    this.metrics.avgBatchSize =
      this.metrics.totalRecords / this.metrics.totalBatches;

    const prevTotal =
      this.metrics.avgInsertTimeMs * (this.metrics.totalBatches - 1);
    this.metrics.avgInsertTimeMs =
      (prevTotal + insertTimeMs) / this.metrics.totalBatches;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getMetrics(): BatchMetrics {
    return { ...this.metrics };
  }
}

const worker = new BatchWorker();

async function main(): Promise<void> {
  process.on("SIGTERM", async () => {
    logger.info("Received SIGTERM, shutting down gracefully");
    await worker.stop();
    await redisService.shutdown();
    await databaseService.shutdown();
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    logger.info("Received SIGINT, shutting down gracefully");
    await worker.stop();
    await redisService.shutdown();
    await databaseService.shutdown();
    process.exit(0);
  });

  await worker.start();
}

main().catch((err) => {
  logger.fatal({ err }, "Worker failed to start");
  process.exit(1);
});
