import { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import { v4 as uuidv4 } from "uuid";
import { telemetryService } from "../services/telemetry.service.js";
import {
  MessageBusService,
  DispatchMessage,
} from "../services/message-bus.service.js";
import { SessionService } from "../services/session.service.js";
import { messageBatchingService } from "../services/message-batching.service.js";
import { logger } from "../utils/logger.js";
import { config } from "../config/index.js";

interface RiderConnection {
  ws: WebSocket;
  riderId: string;
  type: "rider" | "user";
  connectionId: string;
  lastHeartbeat: number;
  isAlive: boolean;
}

interface AuthPayload {
  riderId: string;
  type: "rider" | "user";
  token?: string;
  metadata?: Record<string, unknown>;
}

const connections = new Map<string, RiderConnection>();
const riderToConnection = new Map<string, string>();

let messageBusService: MessageBusService;
let sessionService: SessionService;
let serverId: string;

export async function initializeDistributedServices(): Promise<void> {
  serverId = `server-${process.env.HOSTNAME || uuidv4().slice(0, 8)}`;

  messageBusService = new MessageBusService();
  sessionService = new SessionService(serverId);

  await Promise.all([
    messageBusService.initialize(),
    sessionService.initialize(),
  ]);

  messageBusService.onMessage("*", handleDistributedMessage);

  logger.info({ serverId }, "Distributed services initialized");
}

async function handleDistributedMessage(
  message: DispatchMessage
): Promise<void> {
  const { targetUserId, type, payload, id, requiresAck, sequence } = message;

  if (!targetUserId) {
    logger.warn({ messageId: id }, "Received message without target user");
    return;
  }

  const isDuplicate = await sessionService.isDuplicateMessage(id);
  if (isDuplicate) {
    logger.debug({ messageId: id }, "Duplicate message detected, skipping");
    return;
  }

  const connectionId = riderToConnection.get(targetUserId);
  if (!connectionId) {
    logger.debug(
      { targetUserId, messageId: id },
      "User not connected to this server"
    );
    return;
  }

  const conn = connections.get(connectionId);
  if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
    logger.warn({ targetUserId, connectionId }, "Connection not available");
    return;
  }

  await sessionService.markMessageProcessed(id);

  const priority = requiresAck ? "high" : "normal";
  messageBatchingService.queueMessage(
    connectionId,
    type,
    {
      ...(payload as object),
      _messageId: id,
      _sequence: sequence,
    },
    priority
  );

  messageBatchingService.sendBatch(conn.ws, connectionId);
}

export async function websocketRoutes(fastify: FastifyInstance): Promise<void> {
  await initializeDistributedServices();

  const heartbeatInterval = setInterval(() => {
    pruneZombieConnections();
  }, config.websocket.heartbeatIntervalMs);

  const batchFlushInterval = setInterval(() => {
    for (const [connectionId, conn] of connections) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        messageBatchingService.sendBatch(conn.ws, connectionId);
      }
    }
  }, 100);

  fastify.addHook("onClose", async () => {
    clearInterval(heartbeatInterval);
    clearInterval(batchFlushInterval);

    for (const [_, conn] of connections) {
      await sessionService.markOffline(conn.riderId);
    }

    await Promise.all([
      messageBusService.shutdown(),
      sessionService.shutdown(),
      messageBatchingService.shutdown(),
    ]);
  });

  fastify.get(
    "/ws",
    { websocket: true },
    async (socket: WebSocket, _request: FastifyRequest) => {
      const connectionId = uuidv4();
      let authenticated = false;
      let riderId: string | null = null;
      let userType: "rider" | "user" = "rider";

      const authTimeout = setTimeout(() => {
        if (!authenticated) {
          socket.close(4001, "Authentication timeout");
        }
      }, 10000);

      socket.on("message", async (data: Buffer) => {
        try {
          const message = JSON.parse(data.toString());

          if (!authenticated) {
            if (message.type === "auth") {
              const authResult = await handleAuth(
                socket,
                connectionId,
                message.payload
              );
              if (authResult) {
                authenticated = true;
                riderId = authResult.riderId;
                userType = authResult.type;
                clearTimeout(authTimeout);
              }
            }
            return;
          }

          await handleMessage(
            socket,
            connectionId,
            riderId!,
            userType,
            message
          );
        } catch (err) {
          logger.error(
            { err, connectionId },
            "Error processing WebSocket message"
          );
          sendError(socket, "Invalid message format");
        }
      });

      socket.on("pong", () => {
        const conn = connections.get(connectionId);
        if (conn) {
          conn.isAlive = true;
          conn.lastHeartbeat = Date.now();
        }
      });

      socket.on("close", async () => {
        clearTimeout(authTimeout);
        await handleDisconnect(connectionId, riderId);
      });

      socket.on("error", (err) => {
        logger.error({ err, connectionId }, "WebSocket error");
      });
    }
  );

  fastify.get("/ws/stats", async () => {
    const [sessionStats, batchingStats, clusterStats] = await Promise.all([
      sessionService.getGlobalStats(),
      messageBatchingService.getGlobalStats(),
      messageBusService.getClusterStats(),
    ]);

    return {
      local: {
        connections: connections.size,
        serverId,
      },
      sessions: sessionStats,
      batching: batchingStats,
      cluster: clusterStats,
    };
  });
}

export function getConnectionStats(): {
  connections: number;
  riders: number;
  users: number;
} {
  let riders = 0;
  let users = 0;
  for (const [, conn] of connections) {
    if (conn.type === "rider") riders++;
    else users++;
  }
  return { connections: connections.size, riders, users };
}

async function handleAuth(
  ws: WebSocket,
  connectionId: string,
  payload: AuthPayload
): Promise<{ riderId: string; type: "rider" | "user" } | null> {
  const { riderId, type, metadata } = payload;

  if (!riderId || !type) {
    sendError(ws, "Missing riderId or type");
    ws.close(4002, "Invalid auth payload");
    return null;
  }

  const existingSession = await sessionService.getSession(riderId);

  if (existingSession && existingSession.serverId !== serverId) {
    await sessionService.migrateSession(riderId, connectionId);

    const pendingMessages = await messageBusService.getPendingMessages(riderId);
    if (pendingMessages.length > 0) {
      logger.info(
        { riderId, pendingCount: pendingMessages.length },
        "Replaying pending messages"
      );

      for (const msg of pendingMessages) {
        messageBatchingService.queueMessage(
          connectionId,
          msg.type,
          msg.payload,
          "high"
        );
      }
    }
  } else {
    await sessionService.createSession(riderId, type, connectionId, metadata);
  }

  const conn: RiderConnection = {
    ws,
    riderId,
    type,
    connectionId,
    lastHeartbeat: Date.now(),
    isAlive: true,
  };

  connections.set(connectionId, conn);
  riderToConnection.set(riderId, connectionId);

  messageBatchingService.registerClient(connectionId);

  await messageBusService.subscribeToUser(riderId);

  sendMessage(ws, "auth_success", {
    connectionId,
    serverId,
    timestamp: Date.now(),
  });

  logger.info(
    { riderId, type, connectionId, serverId },
    "Client authenticated"
  );
  return { riderId, type };
}

async function handleMessage(
  ws: WebSocket,
  connectionId: string,
  riderId: string,
  userType: "rider" | "user",
  message: { type: string; payload?: unknown; ackId?: string }
): Promise<void> {
  const { type, payload, ackId } = message;

  if (ackId) {
    await messageBusService.acknowledgePendingMessage(riderId, ackId);
    await sessionService.updateSession(riderId, {
      lastSequenceAck: Date.now(),
    });
  }

  switch (type) {
    case "location": {
      if (userType !== "rider") {
        sendError(ws, "Only riders can send location updates");
        return;
      }

      const { lat, lng, heading, speed, accuracy } = payload as {
        lat: number;
        lng: number;
        heading?: number;
        speed?: number;
        accuracy?: number;
      };

      await telemetryService.ingestTelemetry({
        riderId,
        latitude: lat,
        longitude: lng,
        timestamp: Date.now(),
        heading,
        speed,
        accuracy,
        status: 2,
      });
      break;
    }

    case "heartbeat": {
      const conn = connections.get(connectionId);
      if (conn) {
        conn.lastHeartbeat = Date.now();
        conn.isAlive = true;
      }
      await sessionService.refreshSessionTTL(riderId);
      sendMessage(ws, "heartbeat_ack", { timestamp: Date.now() });
      break;
    }

    case "subscribe_area": {
      const { lat, lng, radiusKm } = payload as {
        lat: number;
        lng: number;
        radiusKm: number;
      };

      logger.info(
        { riderId, lat, lng, radiusKm },
        "Area subscription requested"
      );
      sendMessage(ws, "subscribe_ack", { lat, lng, radiusKm });
      break;
    }

    case "trip_accept": {
      const { tripId } = payload as { tripId: string };
      await sessionService.setActiveTripForUser(riderId, tripId);

      await messageBusService.publish("dispatch:trip", "trip:accepted", {
        tripId,
        riderId,
        timestamp: Date.now(),
      });

      sendMessage(ws, "trip_accept_ack", { tripId });
      break;
    }

    case "trip_complete": {
      const { tripId } = payload as { tripId: string };
      await sessionService.clearActiveTripForUser(riderId);

      await messageBusService.publish("dispatch:trip", "trip:completed", {
        tripId,
        riderId,
        timestamp: Date.now(),
      });

      sendMessage(ws, "trip_complete_ack", { tripId });
      break;
    }

    default:
      logger.warn({ type, riderId }, "Unknown message type");
      sendError(ws, `Unknown message type: ${type}`);
  }
}

async function handleDisconnect(
  connectionId: string,
  riderId: string | null
): Promise<void> {
  const conn = connections.get(connectionId);

  if (conn) {
    messageBatchingService.unregisterClient(connectionId);
  }

  connections.delete(connectionId);

  if (riderId) {
    riderToConnection.delete(riderId);
    await sessionService.markOffline(riderId);

    logger.info({ riderId, connectionId }, "Client disconnected");
  }
}

function pruneZombieConnections(): void {
  const now = Date.now();
  const zombieThreshold = config.websocket.zombieTimeoutMs;

  for (const [connectionId, conn] of connections) {
    if (!conn.isAlive || now - conn.lastHeartbeat > zombieThreshold) {
      logger.warn(
        { connectionId, riderId: conn.riderId },
        "Pruning zombie connection"
      );
      conn.ws.terminate();
      handleDisconnect(connectionId, conn.riderId);
      continue;
    }

    conn.isAlive = false;
    conn.ws.ping();
  }
}

function sendMessage(ws: WebSocket, type: string, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, payload, timestamp: Date.now() }));
  }
}

function sendError(ws: WebSocket, error: string): void {
  sendMessage(ws, "error", { error });
}

export { connections, messageBusService, sessionService, serverId };
