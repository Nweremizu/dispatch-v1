import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { config } from "./config/index.js";
import { logger } from "./utils/logger.js";
import { redisService } from "./services/redis.service.js";
import { databaseService } from "./services/database.service.js";
import { telemetryRoutes } from "./routes/telemetry.routes.js";
import {
  websocketRoutes,
  getConnectionStats,
} from "./routes/websocket.routes.js";
import { matchingRoutes } from "./routes/matching.routes.js";
import { registry, wsConnectionsGauge } from "./observability/metrics.js";

const fastify = Fastify({
  logger: false,
  trustProxy: true,
  bodyLimit: config.websocket.maxPayloadSize,
});

async function buildServer() {
  await fastify.register(cors, {
    origin: "*", // allow all origins
    // add urls and methods as needed

    methods: ["GET", "POST", "PUT", "DELETE"],
  });

  await fastify.register(websocket, {
    options: {
      maxPayload: config.websocket.maxPayloadSize,
      clientTracking: false,
    },
  });

  fastify.get("/health", async () => {
    return { status: "ok", timestamp: Date.now() };
  });

  fastify.get("/metrics", async (_request, reply) => {
    const ws = getConnectionStats();
    wsConnectionsGauge.set(ws.connections);
    reply.header("Content-Type", registry.contentType);
    return registry.metrics();
  });

  fastify.get("/ready", async (_request, reply) => {
    try {
      const redisMetrics = await redisService.getMetrics();
      const wsStats = getConnectionStats();

      return {
        status: "ready",
        redis: { connected: redisMetrics.geoSetSize >= 0 },
        websocket: wsStats,
        timestamp: Date.now(),
      };
    } catch {
      return reply.status(503).send({ status: "not_ready" });
    }
  });

  await fastify.register(telemetryRoutes, { prefix: "/api" });
  await fastify.register(websocketRoutes);
  await fastify.register(matchingRoutes, { prefix: "/api" });

  return fastify;
}

async function start() {
  try {
    logger.info("Initializing services...");

    await redisService.initialize();
    await databaseService.initialize();

    const server = await buildServer();

    await server.listen({
      port: config.server.port,
      host: config.server.host,
    });

    logger.info(
      { port: config.server.port, host: config.server.host },
      "Server started"
    );

    const shutdown = async (signal: string) => {
      logger.info({ signal }, "Shutting down server...");

      await server.close();
      await redisService.shutdown();
      await databaseService.shutdown();

      logger.info("Shutdown complete");
      process.exit(0);
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (err) {
    logger.fatal({ err }, "Failed to start server");
    process.exit(1);
  }
}

start();
