import Redis from 'ioredis';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

export interface UserSession {
  id: string;
  type: 'rider' | 'user';
  serverId: string;
  connectionId: string;
  status: 'online' | 'offline' | 'away';
  currentTripId?: string;
  lastSequenceAck: number;
  metadata: Record<string, unknown>;
  connectedAt: number;
  lastActivity: number;
}

export interface ConnectionMapping {
  userId: string;
  serverId: string;
  connectionId: string;
  timestamp: number;
}

export class SessionService {
  private client: Redis;
  private localServerId: string;
  private isInitialized = false;

  private readonly KEYS = {
    SESSION: 'session:',
    CONNECTION_MAP: 'connections:map',
    SERVER_USERS: 'server:users:',
    ACTIVE_TRIPS: 'active:trips:',
    DEDUP: 'dedup:',
  };

  private readonly SESSION_TTL = 3600;
  private readonly DEDUP_TTL = 300;

  constructor(serverId: string) {
    this.localServerId = serverId;
    this.client = new Redis(config.redis.url, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });

    this.client.on('error', (err) => logger.error({ err }, 'Session service error'));
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;
    await this.client.connect();
    this.isInitialized = true;
    logger.info('Session service initialized');
  }

  async createSession(
    userId: string,
    type: 'rider' | 'user',
    connectionId: string,
    metadata?: Record<string, unknown>
  ): Promise<UserSession> {
    const session: UserSession = {
      id: userId,
      type,
      serverId: this.localServerId,
      connectionId,
      status: 'online',
      lastSequenceAck: 0,
      metadata: metadata || {},
      connectedAt: Date.now(),
      lastActivity: Date.now(),
    };

    const pipeline = this.client.pipeline();

    pipeline.hset(
      `${this.KEYS.SESSION}${userId}`,
      'data', JSON.stringify(session)
    );
    pipeline.expire(`${this.KEYS.SESSION}${userId}`, this.SESSION_TTL);

    pipeline.hset(
      this.KEYS.CONNECTION_MAP,
      userId,
      JSON.stringify({
        userId,
        serverId: this.localServerId,
        connectionId,
        timestamp: Date.now(),
      } as ConnectionMapping)
    );

    pipeline.sadd(`${this.KEYS.SERVER_USERS}${this.localServerId}`, userId);

    await pipeline.exec();

    logger.info({ userId, type, serverId: this.localServerId }, 'Session created');
    return session;
  }

  async getSession(userId: string): Promise<UserSession | null> {
    const data = await this.client.hget(`${this.KEYS.SESSION}${userId}`, 'data');
    if (!data) return null;
    return JSON.parse(data) as UserSession;
  }

  async updateSession(
    userId: string,
    updates: Partial<Pick<UserSession, 'status' | 'currentTripId' | 'lastSequenceAck' | 'metadata'>>
  ): Promise<void> {
    const session = await this.getSession(userId);
    if (!session) {
      logger.warn({ userId }, 'Attempted to update non-existent session');
      return;
    }

    const updated: UserSession = {
      ...session,
      ...updates,
      lastActivity: Date.now(),
    };

    await this.client.hset(
      `${this.KEYS.SESSION}${userId}`,
      'data', JSON.stringify(updated)
    );
    await this.client.expire(`${this.KEYS.SESSION}${userId}`, this.SESSION_TTL);
  }

  async migrateSession(
    userId: string,
    newConnectionId: string
  ): Promise<UserSession | null> {
    const session = await this.getSession(userId);
    if (!session) return null;

    const oldServerId = session.serverId;

    session.serverId = this.localServerId;
    session.connectionId = newConnectionId;
    session.status = 'online';
    session.lastActivity = Date.now();

    const pipeline = this.client.pipeline();

    pipeline.hset(`${this.KEYS.SESSION}${userId}`, 'data', JSON.stringify(session));
    pipeline.expire(`${this.KEYS.SESSION}${userId}`, this.SESSION_TTL);

    pipeline.hset(
      this.KEYS.CONNECTION_MAP,
      userId,
      JSON.stringify({
        userId,
        serverId: this.localServerId,
        connectionId: newConnectionId,
        timestamp: Date.now(),
      } as ConnectionMapping)
    );

    if (oldServerId !== this.localServerId) {
      pipeline.srem(`${this.KEYS.SERVER_USERS}${oldServerId}`, userId);
    }
    pipeline.sadd(`${this.KEYS.SERVER_USERS}${this.localServerId}`, userId);

    await pipeline.exec();

    logger.info(
      { userId, oldServerId, newServerId: this.localServerId },
      'Session migrated'
    );

    return session;
  }

  async destroySession(userId: string): Promise<void> {
    const session = await this.getSession(userId);

    const pipeline = this.client.pipeline();
    pipeline.del(`${this.KEYS.SESSION}${userId}`);
    pipeline.hdel(this.KEYS.CONNECTION_MAP, userId);

    if (session) {
      pipeline.srem(`${this.KEYS.SERVER_USERS}${session.serverId}`, userId);
    }

    await pipeline.exec();
    logger.info({ userId }, 'Session destroyed');
  }

  async markOffline(userId: string): Promise<void> {
    await this.updateSession(userId, { status: 'offline' });
  }

  async getConnectionMapping(userId: string): Promise<ConnectionMapping | null> {
    const data = await this.client.hget(this.KEYS.CONNECTION_MAP, userId);
    if (!data) return null;
    return JSON.parse(data) as ConnectionMapping;
  }

  async getUsersOnServer(serverId: string): Promise<string[]> {
    return this.client.smembers(`${this.KEYS.SERVER_USERS}${serverId}`);
  }

  async setActiveTripForUser(userId: string, tripId: string): Promise<void> {
    await this.client.set(
      `${this.KEYS.ACTIVE_TRIPS}${userId}`,
      tripId,
      'EX', this.SESSION_TTL
    );
    await this.updateSession(userId, { currentTripId: tripId });
  }

  async getActiveTripForUser(userId: string): Promise<string | null> {
    return this.client.get(`${this.KEYS.ACTIVE_TRIPS}${userId}`);
  }

  async clearActiveTripForUser(userId: string): Promise<void> {
    await this.client.del(`${this.KEYS.ACTIVE_TRIPS}${userId}`);
    await this.updateSession(userId, { currentTripId: undefined });
  }

  async isDuplicateMessage(messageId: string): Promise<boolean> {
    const key = `${this.KEYS.DEDUP}${messageId}`;
    const result = await this.client.set(key, '1', 'EX', this.DEDUP_TTL, 'NX');
    return result === null;
  }

  async markMessageProcessed(messageId: string): Promise<void> {
    const key = `${this.KEYS.DEDUP}${messageId}`;
    await this.client.set(key, '1', 'EX', this.DEDUP_TTL);
  }

  async getGlobalStats(): Promise<{
    totalSessions: number;
    onlineSessions: number;
    sessionsPerServer: Record<string, number>;
  }> {
    const connectionData = await this.client.hgetall(this.KEYS.CONNECTION_MAP);
    const connections = Object.values(connectionData).map(
      (c) => JSON.parse(c) as ConnectionMapping
    );

    const sessionsPerServer: Record<string, number> = {};
    for (const conn of connections) {
      sessionsPerServer[conn.serverId] = (sessionsPerServer[conn.serverId] || 0) + 1;
    }

    return {
      totalSessions: connections.length,
      onlineSessions: connections.length,
      sessionsPerServer,
    };
  }

  async refreshSessionTTL(userId: string): Promise<void> {
    await this.client.expire(`${this.KEYS.SESSION}${userId}`, this.SESSION_TTL);
    await this.updateSession(userId, {});
  }

  async shutdown(): Promise<void> {
    const users = await this.getUsersOnServer(this.localServerId);
    if (users.length > 0) {
      const pipeline = this.client.pipeline();
      for (const userId of users) {
        pipeline.hset(
          `${this.KEYS.SESSION}${userId}`,
          'status', 'offline'
        );
      }
      await pipeline.exec();
    }

    await this.client.quit();
    logger.info('Session service shutdown');
  }
}
