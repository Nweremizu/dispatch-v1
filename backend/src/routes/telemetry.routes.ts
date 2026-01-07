import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { telemetryService } from "../services/telemetry.service.js";
import { redisService } from "../services/redis.service.js";

interface TelemetryBody {
  riderId: string;
  latitude: number;
  longitude: number;
  timestamp?: number;
  speed?: number;
  heading?: number;
  accuracy?: number;
  status?: number;
}

interface BatchTelemetryBody {
  updates: TelemetryBody[];
}

const telemetryBodySchema = {
  type: "object",
  required: ["riderId", "latitude", "longitude"],
  properties: {
    riderId: { type: "string", minLength: 1, maxLength: 64 },
    latitude: { type: "number", minimum: -90, maximum: 90 },
    longitude: { type: "number", minimum: -180, maximum: 180 },
    timestamp: { type: "number" },
    speed: { type: "number", minimum: 0 },
    heading: { type: "number", minimum: 0, maximum: 360 },
    accuracy: { type: "number", minimum: 0 },
    status: { type: "number", minimum: 0, maximum: 4 },
  },
};

export async function telemetryRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Body: TelemetryBody }>(
    "/telemetry",
    {
      schema: {
        body: telemetryBodySchema,
        response: {
          200: {
            type: "object",
            properties: {
              accepted: { type: "boolean" },
              streamId: { type: "string" },
              serverTimestamp: { type: "number" },
            },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: TelemetryBody }>,
      reply: FastifyReply
    ) => {
      const {
        riderId,
        latitude,
        longitude,
        timestamp,
        speed,
        heading,
        accuracy,
        status,
      } = request.body;

      const result = await telemetryService.ingestTelemetry({
        riderId,
        latitude,
        longitude,
        timestamp: timestamp ?? Date.now(),
        speed,
        heading,
        accuracy,
        status,
      });

      return reply.send({
        accepted: result.accepted,
        streamId: result.streamId,
        serverTimestamp: Date.now(),
      });
    }
  );

  fastify.post<{ Body: BatchTelemetryBody }>(
    "/telemetry/batch",
    {
      schema: {
        body: {
          type: "object",
          required: ["updates"],
          properties: {
            updates: {
              type: "array",
              items: telemetryBodySchema,
              maxItems: 100,
            },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: BatchTelemetryBody }>,
      reply: FastifyReply
    ) => {
      const { updates } = request.body;

      const result = await telemetryService.ingestBatch(
        updates.map((u) => ({
          riderId: u.riderId,
          latitude: u.latitude,
          longitude: u.longitude,
          timestamp: u.timestamp ?? Date.now(),
          speed: u.speed,
          heading: u.heading,
          accuracy: u.accuracy,
          status: u.status,
        }))
      );

      return reply.send({
        accepted: result.accepted,
        debounced: result.debounced,
        failed: result.failed,
        serverTimestamp: Date.now(),
      });
    }
  );

  fastify.get("/telemetry/metrics", async (_request, reply) => {
    const [ingestionMetrics, backpressure, redisMetrics] = await Promise.all([
      telemetryService.getMetrics(),
      telemetryService.getBackpressureStatus(),
      redisService.getMetrics(),
    ]);

    return reply.send({
      ingestion: ingestionMetrics,
      backpressure,
      redis: redisMetrics,
    });
  });

  fastify.get("/telemetry/health", async (_request, reply) => {
    const backpressure = await telemetryService.getBackpressureStatus();

    if (backpressure.isBackpressured) {
      return reply.status(503).send({
        status: "degraded",
        reason: "backpressure",
        lag: backpressure.lagSeconds,
      });
    }

    return reply.send({ status: "healthy" });
  });
}
