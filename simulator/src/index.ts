import WebSocket from 'ws';
import pino from 'pino';

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport:
    process.env.NODE_ENV !== 'production'
      ? { target: 'pino-pretty', options: { colorize: true } }
      : undefined,
});

interface SimulatorConfig {
  wsUrl: string;
  ridersPerInstance: number;
  gpsUpdateIntervalMs: number;
  bounds: {
    latMin: number;
    latMax: number;
    lngMin: number;
    lngMax: number;
  };
}

interface RiderState {
  id: string;
  latitude: number;
  longitude: number;
  speed: number;
  heading: number;
  ws: WebSocket | null;
  connected: boolean;
  updateCount: number;
}

interface SimulatorMetrics {
  totalRiders: number;
  connectedRiders: number;
  totalUpdates: number;
  updatesPerSecond: number;
  avgLatencyMs: number;
  errors: number;
}

const config: SimulatorConfig = {
  wsUrl: process.env.WS_URL || 'ws://localhost:3000/ws',
  ridersPerInstance: parseInt(process.env.RIDERS_PER_INSTANCE || '1000', 10),
  gpsUpdateIntervalMs: parseInt(process.env.GPS_UPDATE_INTERVAL_MS || '5000', 10),
  bounds: {
    latMin: parseFloat(process.env.SIMULATION_BOUNDS_LAT_MIN || '6.4'),
    latMax: parseFloat(process.env.SIMULATION_BOUNDS_LAT_MAX || '6.6'),
    lngMin: parseFloat(process.env.SIMULATION_BOUNDS_LNG_MIN || '3.3'),
    lngMax: parseFloat(process.env.SIMULATION_BOUNDS_LNG_MAX || '3.5'),
  },
};

class RiderSimulator {
  private riders: Map<string, RiderState> = new Map();
  private metrics: SimulatorMetrics = {
    totalRiders: 0,
    connectedRiders: 0,
    totalUpdates: 0,
    updatesPerSecond: 0,
    avgLatencyMs: 0,
    errors: 0,
  };
  private latencies: number[] = [];
  private updateTimestamps: number[] = [];
  private isRunning = false;

  async start(): Promise<void> {
    logger.info({ config }, 'Starting rider simulator');
    this.isRunning = true;

    for (let i = 0; i < config.ridersPerInstance; i++) {
      const riderId = `sim-${process.pid}-${i.toString().padStart(4, '0')}`;
      await this.createRider(riderId);

      if (i % 100 === 0) {
        logger.info({ progress: i, total: config.ridersPerInstance }, 'Creating riders...');
        await this.sleep(10);
      }
    }

    logger.info({ totalRiders: this.riders.size }, 'All riders created, starting updates');

    this.startUpdateLoop();
    this.startMetricsLoop();
  }

  private async createRider(riderId: string): Promise<void> {
    const state: RiderState = {
      id: riderId,
      latitude: this.randomInRange(config.bounds.latMin, config.bounds.latMax),
      longitude: this.randomInRange(config.bounds.lngMin, config.bounds.lngMax),
      speed: Math.random() * 30,
      heading: Math.random() * 360,
      ws: null,
      connected: false,
      updateCount: 0,
    };

    this.riders.set(riderId, state);
    this.metrics.totalRiders++;

    this.connectRider(state);
  }

  private connectRider(state: RiderState): void {
    const ws = new WebSocket(config.wsUrl);

    ws.on('open', () => {
      state.connected = true;
      state.ws = ws;
      this.metrics.connectedRiders++;

      ws.send(JSON.stringify({
        type: 'register',
        payload: { riderId: state.id },
      }));
    });

    ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'telemetry_ack' && msg.accepted) {
          this.metrics.totalUpdates++;
        }
      } catch {
        // Ignore parse errors
      }
    });

    ws.on('close', () => {
      state.connected = false;
      state.ws = null;
      this.metrics.connectedRiders--;

      if (this.isRunning) {
        setTimeout(() => this.connectRider(state), 5000);
      }
    });

    ws.on('error', (err) => {
      this.metrics.errors++;
      logger.debug({ riderId: state.id, err: err.message }, 'WebSocket error');
    });
  }

  private startUpdateLoop(): void {
    const batchSize = 100;
    const riderArray = Array.from(this.riders.values());
    let currentIndex = 0;

    const intervalMs = Math.max(1, Math.floor(config.gpsUpdateIntervalMs / (config.ridersPerInstance / batchSize)));

    setInterval(() => {
      const batch = riderArray.slice(currentIndex, currentIndex + batchSize);
      
      for (const rider of batch) {
        if (rider.connected && rider.ws) {
          this.updateRiderPosition(rider);
          this.sendTelemetry(rider);
        }
      }

      currentIndex = (currentIndex + batchSize) % riderArray.length;
    }, intervalMs);
  }

  private updateRiderPosition(rider: RiderState): void {
    const speedKmh = rider.speed;
    const headingRad = (rider.heading * Math.PI) / 180;
    const intervalHours = config.gpsUpdateIntervalMs / 3600000;
    const distanceKm = speedKmh * intervalHours;

    const distanceDeg = distanceKm / 111;
    rider.latitude += distanceDeg * Math.cos(headingRad);
    rider.longitude += distanceDeg * Math.sin(headingRad);

    if (
      rider.latitude < config.bounds.latMin ||
      rider.latitude > config.bounds.latMax ||
      rider.longitude < config.bounds.lngMin ||
      rider.longitude > config.bounds.lngMax
    ) {
      rider.heading = (rider.heading + 180) % 360;
      rider.latitude = Math.max(config.bounds.latMin, Math.min(config.bounds.latMax, rider.latitude));
      rider.longitude = Math.max(config.bounds.lngMin, Math.min(config.bounds.lngMax, rider.longitude));
    }

    if (Math.random() < 0.1) {
      rider.heading = (rider.heading + (Math.random() - 0.5) * 90) % 360;
    }
    if (Math.random() < 0.05) {
      rider.speed = Math.max(0, Math.min(60, rider.speed + (Math.random() - 0.5) * 10));
    }
  }

  private sendTelemetry(rider: RiderState): void {
    if (!rider.ws || rider.ws.readyState !== WebSocket.OPEN) return;

    const startTime = Date.now();

    rider.ws.send(JSON.stringify({
      type: 'telemetry',
      payload: {
        latitude: rider.latitude,
        longitude: rider.longitude,
        speed: rider.speed,
        heading: rider.heading,
        accuracy: 5 + Math.random() * 10,
      },
    }));

    rider.updateCount++;
    this.updateTimestamps.push(startTime);
    
    if (this.updateTimestamps.length > 1000) {
      this.updateTimestamps.shift();
    }
  }

  private startMetricsLoop(): void {
    setInterval(() => {
      const now = Date.now();
      const windowStart = now - 1000;
      const recentUpdates = this.updateTimestamps.filter((t) => t > windowStart);
      this.metrics.updatesPerSecond = recentUpdates.length;

      logger.info({
        connected: this.metrics.connectedRiders,
        total: this.metrics.totalRiders,
        updatesPerSec: this.metrics.updatesPerSecond,
        totalUpdates: this.metrics.totalUpdates,
        errors: this.metrics.errors,
      }, 'Simulator metrics');
    }, 5000);
  }

  private randomInRange(min: number, max: number): number {
    return min + Math.random() * (max - min);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    for (const rider of this.riders.values()) {
      rider.ws?.close();
    }
    this.riders.clear();
  }
}

const simulator = new RiderSimulator();

process.on('SIGTERM', async () => {
  logger.info('Received SIGTERM, shutting down');
  await simulator.stop();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('Received SIGINT, shutting down');
  await simulator.stop();
  process.exit(0);
});

simulator.start().catch((err) => {
  logger.fatal({ err }, 'Simulator failed');
  process.exit(1);
});
