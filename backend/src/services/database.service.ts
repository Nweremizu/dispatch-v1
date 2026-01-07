import pg from 'pg';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import type { TelemetryData } from './redis.service.js';

const { Pool } = pg;

export class DatabaseService {
  private pool: pg.Pool;
  private isInitialized = false;

  constructor() {
    this.pool = new Pool({
      connectionString: config.database.url,
      min: config.database.pool.min,
      max: config.database.pool.max,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });

    this.pool.on('error', (err) => {
      logger.error({ err }, 'Unexpected database pool error');
    });
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    const client = await this.pool.connect();
    try {
      await client.query('SELECT 1');
      logger.info('Database connection verified');
      this.isInitialized = true;
    } finally {
      client.release();
    }
  }

  async batchInsertLocationHistory(
    updates: Array<{ data: TelemetryData }>
  ): Promise<{ inserted: number; duration: number }> {
    if (updates.length === 0) {
      return { inserted: 0, duration: 0 };
    }

    const startTime = Date.now();
    const client = await this.pool.connect();

    try {
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let paramIndex = 1;

      for (const { data } of updates) {
        placeholders.push(
          `($${paramIndex}, ST_SetSRID(ST_MakePoint($${paramIndex + 1}, $${paramIndex + 2}), 4326)::geography, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, to_timestamp($${paramIndex + 6}::bigint / 1000.0))`
        );
        values.push(
          data.riderId,
          data.longitude,
          data.latitude,
          data.speed ?? null,
          data.heading ?? null,
          data.accuracy ?? null,
          data.timestamp
        );
        paramIndex += 7;
      }

      const query = `
        INSERT INTO location_history (rider_id, location, speed_kmh, heading, accuracy_meters, recorded_at)
        VALUES ${placeholders.join(', ')}
        ON CONFLICT DO NOTHING
      `;

      await client.query('BEGIN');
      const result = await client.query(query, values);
      await client.query('COMMIT');

      const duration = Date.now() - startTime;
      logger.info(
        { inserted: result.rowCount, batchSize: updates.length, duration },
        'Batch insert completed'
      );

      return { inserted: result.rowCount ?? 0, duration };
    } catch (err) {
      await client.query('ROLLBACK');
      logger.error({ err, batchSize: updates.length }, 'Batch insert failed');
      throw err;
    } finally {
      client.release();
    }
  }

  async syncRiderLocation(
    riderId: string,
    latitude: number,
    longitude: number
  ): Promise<void> {
    await this.pool.query(
      `
      UPDATE riders
      SET current_location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
          last_location_update = NOW()
      WHERE external_id = $3
      `,
      [longitude, latitude, riderId]
    );
  }

  async getOrCreateRider(externalId: string, name?: string): Promise<string> {
    const result = await this.pool.query(
      `
      INSERT INTO riders (external_id, name, status)
      VALUES ($1, $2, 'available')
      ON CONFLICT (external_id) DO UPDATE SET updated_at = NOW()
      RETURNING id
      `,
      [externalId, name ?? `Rider-${externalId.slice(0, 8)}`]
    );
    return result.rows[0].id;
  }

  async getRiderByExternalId(externalId: string): Promise<{
    id: string;
    name: string;
    phone: string | null;
    vehicleType: string;
    rating: number;
  } | null> {
    const result = await this.pool.query(
      `SELECT id, name, phone, vehicle_type as "vehicleType", rating FROM riders WHERE external_id = $1`,
      [externalId]
    );
    return result.rows[0] ?? null;
  }

  async getLocationHistoryStats(): Promise<{
    totalRecords: number;
    oldestRecord: Date | null;
    newestRecord: Date | null;
  }> {
    const result = await this.pool.query(`
      SELECT 
        COUNT(*) as total,
        MIN(recorded_at) as oldest,
        MAX(recorded_at) as newest
      FROM location_history
    `);

    return {
      totalRecords: parseInt(result.rows[0].total, 10),
      oldestRecord: result.rows[0].oldest,
      newestRecord: result.rows[0].newest,
    };
  }

  async shutdown(): Promise<void> {
    await this.pool.end();
    logger.info('Database pool closed');
  }
}

export const databaseService = new DatabaseService();
