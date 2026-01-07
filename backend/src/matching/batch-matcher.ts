import {
  RiderRequest,
  DriverCandidate,
  MatchCandidate,
  BatchMatchResult,
} from './types.js';
import { scoringEngine } from './scoring-engine.js';
import { logger } from '../utils/logger.js';

interface CostMatrix {
  riders: string[];
  drivers: string[];
  costs: number[][];
  scores: Map<string, MatchCandidate>;
}

export class BatchMatcher {
  private pendingRiders: Map<string, RiderRequest> = new Map();
  private availableDrivers: Map<string, DriverCandidate> = new Map();
  private batchTimer: NodeJS.Timeout | null = null;

  private readonly BATCH_INTERVAL_MS = 2000;
  private readonly MAX_BATCH_SIZE = 500;
  private readonly INFINITY_COST = 1e9;

  startBatching(onBatchComplete: (result: BatchMatchResult) => void): void {
    if (this.batchTimer) return;

    this.batchTimer = setInterval(async () => {
      if (this.pendingRiders.size > 0 && this.availableDrivers.size > 0) {
        const result = await this.processBatch();
        onBatchComplete(result);
      }
    }, this.BATCH_INTERVAL_MS);

    logger.info({ intervalMs: this.BATCH_INTERVAL_MS }, 'Batch matching started');
  }

  stopBatching(): void {
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
  }

  addRider(rider: RiderRequest): void {
    this.pendingRiders.set(rider.id, rider);

    if (this.pendingRiders.size >= this.MAX_BATCH_SIZE) {
      this.triggerImmediateBatch();
    }
  }

  removeRider(riderId: string): void {
    this.pendingRiders.delete(riderId);
  }

  updateDriver(driver: DriverCandidate): void {
    if (!driver.currentTripId) {
      this.availableDrivers.set(driver.id, driver);
    } else {
      this.availableDrivers.delete(driver.id);
    }
  }

  removeDriver(driverId: string): void {
    this.availableDrivers.delete(driverId);
  }

  private async triggerImmediateBatch(): Promise<void> {
    logger.info({ riders: this.pendingRiders.size }, 'Triggering immediate batch');
  }

  async processBatch(): Promise<BatchMatchResult> {
    const startTime = Date.now();

    const riders = Array.from(this.pendingRiders.values());
    const drivers = Array.from(this.availableDrivers.values());

    if (riders.length === 0 || drivers.length === 0) {
      return {
        matches: [],
        unmatched: riders.map(r => r.id),
        totalUtility: 0,
        processingTimeMs: Date.now() - startTime,
      };
    }

    const costMatrix = this.buildCostMatrix(riders, drivers);

    const assignments = this.hungarianAlgorithm(costMatrix.costs);

    const matches: Array<{ riderId: string; driverId: string; score: number }> = [];
    const matchedRiders = new Set<string>();
    const matchedDrivers = new Set<string>();
    let totalUtility = 0;

    for (const [riderIdx, driverIdx] of assignments) {
      if (driverIdx === -1) continue;
      if (costMatrix.costs[riderIdx][driverIdx] >= this.INFINITY_COST) continue;

      const riderId = costMatrix.riders[riderIdx];
      const driverId = costMatrix.drivers[driverIdx];
      const scoreKey = `${riderId}:${driverId}`;
      const candidate = costMatrix.scores.get(scoreKey);

      if (candidate && scoringEngine.verifyDetourConstraint(candidate)) {
        matches.push({
          riderId,
          driverId,
          score: candidate.score,
        });

        matchedRiders.add(riderId);
        matchedDrivers.add(driverId);
        totalUtility += candidate.score;

        this.pendingRiders.delete(riderId);
        this.availableDrivers.delete(driverId);
      }
    }

    const unmatched = riders
      .filter(r => !matchedRiders.has(r.id))
      .map(r => r.id);

    const processingTimeMs = Date.now() - startTime;

    logger.info({
      riders: riders.length,
      drivers: drivers.length,
      matches: matches.length,
      unmatched: unmatched.length,
      totalUtility,
      processingTimeMs,
    }, 'Batch matching completed');

    return {
      matches,
      unmatched,
      totalUtility,
      processingTimeMs,
    };
  }

  private buildCostMatrix(riders: RiderRequest[], drivers: DriverCandidate[]): CostMatrix {
    const n = Math.max(riders.length, drivers.length);
    const costs: number[][] = Array(n).fill(null).map(() => Array(n).fill(this.INFINITY_COST));
    const scores = new Map<string, MatchCandidate>();

    const avgEarnings = drivers.reduce((sum, d) => sum + d.totalEarningsToday, 0) / drivers.length;

    for (let i = 0; i < riders.length; i++) {
      for (let j = 0; j < drivers.length; j++) {
        const rider = riders[i];
        const driver = drivers[j];

        if (driver.capacity < rider.passengers) continue;

        if (rider.preferences?.vehicleType && 
            driver.vehicleType !== rider.preferences.vehicleType) continue;

        const candidate = scoringEngine.scoreCandidate(driver, rider, avgEarnings);

        if (candidate.etaToPickup > rider.maxWaitTime) continue;

        if (!scoringEngine.verifyDetourConstraint(candidate)) continue;

        costs[i][j] = 1 - candidate.score;
        scores.set(`${rider.id}:${driver.id}`, candidate);
      }
    }

    return {
      riders: riders.map(r => r.id),
      drivers: drivers.map(d => d.id),
      costs,
      scores,
    };
  }

  private hungarianAlgorithm(costMatrix: number[][]): Array<[number, number]> {
    const n = costMatrix.length;
    if (n === 0) return [];

    const u = new Array(n + 1).fill(0);
    const v = new Array(n + 1).fill(0);
    const p = new Array(n + 1).fill(0);
    const way = new Array(n + 1).fill(0);

    for (let i = 1; i <= n; i++) {
      p[0] = i;
      let j0 = 0;
      const minv = new Array(n + 1).fill(Infinity);
      const used = new Array(n + 1).fill(false);

      do {
        used[j0] = true;
        const i0 = p[j0];
        let delta = Infinity;
        let j1 = 0;

        for (let j = 1; j <= n; j++) {
          if (!used[j]) {
            const cost = i0 > 0 && i0 <= n && j > 0 && j <= n 
              ? costMatrix[i0 - 1][j - 1] 
              : this.INFINITY_COST;
            const cur = cost - u[i0] - v[j];

            if (cur < minv[j]) {
              minv[j] = cur;
              way[j] = j0;
            }

            if (minv[j] < delta) {
              delta = minv[j];
              j1 = j;
            }
          }
        }

        for (let j = 0; j <= n; j++) {
          if (used[j]) {
            u[p[j]] += delta;
            v[j] -= delta;
          } else {
            minv[j] -= delta;
          }
        }

        j0 = j1;
      } while (p[j0] !== 0);

      do {
        const j1 = way[j0];
        p[j0] = p[j1];
        j0 = j1;
      } while (j0);
    }

    const result: Array<[number, number]> = [];
    for (let j = 1; j <= n; j++) {
      if (p[j] !== 0 && p[j] <= n) {
        result.push([p[j] - 1, j - 1]);
      }
    }

    return result;
  }

  greedyMatch(riders: RiderRequest[], drivers: DriverCandidate[]): BatchMatchResult {
    const startTime = Date.now();
    const matches: Array<{ riderId: string; driverId: string; score: number }> = [];
    const matchedDrivers = new Set<string>();
    let totalUtility = 0;

    const avgEarnings = drivers.reduce((sum, d) => sum + d.totalEarningsToday, 0) / drivers.length;

    const allCandidates: Array<{ rider: RiderRequest; candidate: MatchCandidate }> = [];

    for (const rider of riders) {
      for (const driver of drivers) {
        if (driver.capacity < rider.passengers) continue;

        const candidate = scoringEngine.scoreCandidate(driver, rider, avgEarnings);

        if (candidate.etaToPickup <= rider.maxWaitTime && 
            scoringEngine.verifyDetourConstraint(candidate)) {
          allCandidates.push({ rider, candidate });
        }
      }
    }

    allCandidates.sort((a, b) => b.candidate.score - a.candidate.score);

    const matchedRiders = new Set<string>();

    for (const { rider, candidate } of allCandidates) {
      if (matchedRiders.has(rider.id)) continue;
      if (matchedDrivers.has(candidate.driver.id)) continue;

      matches.push({
        riderId: rider.id,
        driverId: candidate.driver.id,
        score: candidate.score,
      });

      matchedRiders.add(rider.id);
      matchedDrivers.add(candidate.driver.id);
      totalUtility += candidate.score;
    }

    const unmatched = riders
      .filter(r => !matchedRiders.has(r.id))
      .map(r => r.id);

    return {
      matches,
      unmatched,
      totalUtility,
      processingTimeMs: Date.now() - startTime,
    };
  }

  getStats(): {
    pendingRiders: number;
    availableDrivers: number;
    batchActive: boolean;
  } {
    return {
      pendingRiders: this.pendingRiders.size,
      availableDrivers: this.availableDrivers.size,
      batchActive: this.batchTimer !== null,
    };
  }
}

export const batchMatcher = new BatchMatcher();
