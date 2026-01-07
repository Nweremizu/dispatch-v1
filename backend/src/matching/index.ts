import {
  Coordinate,
  DriverCandidate,
  RiderRequest,
  MatchResult,
  MatchCandidate,
  BatchMatchResult,
} from "./types.js";
import { spatialIndex } from "./spatial-index.js";
import { networkGraph } from "./network-graph.js";
import { scoringEngine } from "./scoring-engine.js";
import { fairnessRL } from "./fairness-rl.js";
import { batchMatcher } from "./batch-matcher.js";
import { redisService } from "../services/redis.service.js";
import { logger } from "../utils/logger.js";
import { config } from "../config/index.js";
import {
  matchLatencyMs,
  matchSegmentMs,
  nowMs,
} from "../observability/metrics.js";

type CandidateAudit = {
  squareQueryMs: number;
  redisGeoMs: number;
  mergeFilterMs: number;
};

export class MatchingService {
  private isInitialized = false;
  private avgFleetEarnings = 0;

  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    fairnessRL.initializeGrid({
      minLat: 6.4,
      maxLat: 6.6,
      minLng: 3.3,
      maxLng: 3.5,
    });

    batchMatcher.startBatching(this.handleBatchResult.bind(this));

    this.isInitialized = true;
    logger.info("Matching service initialized");
  }

  private handleBatchResult(result: BatchMatchResult): void {
    logger.info(
      {
        matches: result.matches.length,
        unmatched: result.unmatched.length,
        utility: result.totalUtility.toFixed(2),
        timeMs: result.processingTimeMs,
      },
      "Batch matching result"
    );
  }

  async findMatch(request: RiderRequest): Promise<MatchResult> {
    const t0 = nowMs();
    const startTime = Date.now();

    fairnessRL.recordDemand(request.pickup);

    const candidatesStart = nowMs();
    const candidates = await this.getCandidates(request);
    matchSegmentMs.labels("candidates").observe(nowMs() - candidatesStart);

    const candidatesPruned = candidates.prunedCount;

    if (candidates.drivers.length === 0) {
      matchLatencyMs.labels("single").observe(nowMs() - t0);
      return {
        success: false,
        rider: request,
        alternatives: [],
        processingTimeMs: Date.now() - startTime,
        candidatesEvaluated: 0,
        candidatesPruned,
      };
    }

    const scoringStart = nowMs();
    const scoredCandidates = this.scoreAndRankCandidates(
      candidates.drivers,
      request
    );
    matchSegmentMs.labels("score_rank").observe(nowMs() - scoringStart);

    const verifyStart = nowMs();
    const validCandidates = scoredCandidates.filter(
      (c) =>
        c.etaToPickup <= request.maxWaitTime &&
        scoringEngine.verifyDetourConstraint(c)
    );
    matchSegmentMs.labels("verify").observe(nowMs() - verifyStart);

    if (validCandidates.length === 0) {
      matchLatencyMs.labels("single").observe(nowMs() - t0);
      return {
        success: false,
        rider: request,
        alternatives: scoredCandidates.slice(0, 3),
        processingTimeMs: Date.now() - startTime,
        candidatesEvaluated: scoredCandidates.length,
        candidatesPruned,
      };
    }

    const bestMatch = validCandidates[0];
    const alternatives = validCandidates.slice(1, 4);

    const result: MatchResult = {
      success: true,
      rider: request,
      match: bestMatch,
      alternatives,
      processingTimeMs: Date.now() - startTime,
      candidatesEvaluated: scoredCandidates.length,
      candidatesPruned,
    };

    matchLatencyMs.labels("single").observe(nowMs() - t0);
    return result;
  }

  async findMatchAudited(request: RiderRequest): Promise<
    MatchResult & {
      audit: {
        squareQueryMs: number;
        redisGeoMs: number;
        mergeFilterMs: number;
        scoreRankMs: number;
        verifyMs: number;
        totalMs: number;
      };
    }
  > {
    const totalStart = nowMs();
    const startTime = Date.now();

    fairnessRL.recordDemand(request.pickup);

    const candidates = await this.getCandidatesAudited(request);

    const scoreStart = nowMs();
    const scoredCandidates = this.scoreAndRankCandidates(
      candidates.drivers,
      request
    );
    const scoreRankMs = nowMs() - scoreStart;

    const verifyStart = nowMs();
    const validCandidates = scoredCandidates.filter(
      (c) =>
        c.etaToPickup <= request.maxWaitTime &&
        scoringEngine.verifyDetourConstraint(c)
    );
    const verifyMs = nowMs() - verifyStart;

    const totalMs = nowMs() - totalStart;

    const base: MatchResult = validCandidates.length
      ? {
          success: true,
          rider: request,
          match: validCandidates[0],
          alternatives: validCandidates.slice(1, 4),
          processingTimeMs: Date.now() - startTime,
          candidatesEvaluated: scoredCandidates.length,
          candidatesPruned: candidates.prunedCount,
        }
      : {
          success: false,
          rider: request,
          alternatives: scoredCandidates.slice(0, 3),
          processingTimeMs: Date.now() - startTime,
          candidatesEvaluated: scoredCandidates.length,
          candidatesPruned: candidates.prunedCount,
        };

    return {
      ...base,
      audit: {
        squareQueryMs: candidates.audit.squareQueryMs,
        redisGeoMs: candidates.audit.redisGeoMs,
        mergeFilterMs: candidates.audit.mergeFilterMs,
        scoreRankMs,
        verifyMs,
        totalMs,
      },
    };
  }

  private async getCandidates(request: RiderRequest): Promise<{
    drivers: DriverCandidate[];
    prunedCount: number;
  }> {
    const { drivers, prunedCount } = await this.getCandidatesAudited(request);
    return { drivers, prunedCount };
  }

  private async getCandidatesAudited(request: RiderRequest): Promise<{
    drivers: DriverCandidate[];
    prunedCount: number;
    audit: CandidateAudit;
  }> {
    const radiusKm = config.matching.defaultRadiusKm;

    const squareStart = nowMs();
    const squareCandidates = spatialIndex.querySquare(request.pickup, radiusKm);
    const squareQueryMs = nowMs() - squareStart;

    let redisCandidates: DriverCandidate[] = [];
    let redisGeoMs = 0;
    if (config.matching.useRedisGeoCandidates) {
      const redisStart = nowMs();
      redisCandidates = await this.getRedisGeoCandidates(
        request.pickup,
        radiusKm
      );
      redisGeoMs = nowMs() - redisStart;
    }

    const mergeStart = nowMs();
    const mergedMap = new Map<string, DriverCandidate>();
    for (const driver of squareCandidates) {
      mergedMap.set(driver.id, driver);
    }
    for (const driver of redisCandidates) {
      if (!mergedMap.has(driver.id)) {
        mergedMap.set(driver.id, driver);
      }
    }

    const allCandidates = Array.from(mergedMap.values());

    const availableCandidates = allCandidates.filter((d) => {
      if (d.currentTripId) return false;
      if (d.capacity < request.passengers) return false;
      if (
        request.preferences?.vehicleType &&
        d.vehicleType !== request.preferences.vehicleType
      ) {
        return false;
      }
      return true;
    });
    const mergeFilterMs = nowMs() - mergeStart;

    return {
      drivers: availableCandidates,
      prunedCount: allCandidates.length - availableCandidates.length,
      audit: { squareQueryMs, redisGeoMs, mergeFilterMs },
    };
  }

  private async getRedisGeoCandidates(
    center: Coordinate,
    radiusKm: number
  ): Promise<DriverCandidate[]> {
    const results = await redisService.findNearbyRiders(
      center.lat,
      center.lng,
      radiusKm,
      config.matching.maxCandidates * 2
    );

    return results.map((r) => ({
      id: r.riderId,
      location: { lat: r.latitude, lng: r.longitude },
      bearing: 0,
      speed: 0,
      vehicleType: "standard",
      capacity: 4,
      rating: 4.5,
      idleTime: 0,
      maxDetourMinutes: 15,
      totalEarningsToday: 0,
      completedTripsToday: 0,
    }));
  }

  private scoreAndRankCandidates(
    drivers: DriverCandidate[],
    request: RiderRequest
  ): MatchCandidate[] {
    const scored = drivers.map((driver) =>
      scoringEngine.scoreCandidate(driver, request, this.avgFleetEarnings)
    );

    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, config.matching.maxCandidates);
  }

  async findBatchMatches(requests: RiderRequest[]): Promise<BatchMatchResult> {
    const t0 = nowMs();
    for (const request of requests) {
      batchMatcher.addRider(request);
      fairnessRL.recordDemand(request.pickup);
    }

    const result = await batchMatcher.processBatch();
    matchLatencyMs.labels("batch").observe(nowMs() - t0);
    return result;
  }

  updateDriverLocation(driver: DriverCandidate): void {
    spatialIndex.updateDriver(driver);
    batchMatcher.updateDriver(driver);
    fairnessRL.updateDriverState(driver);
  }

  removeDriver(driverId: string): void {
    spatialIndex.removeDriver(driverId);
    batchMatcher.removeDriver(driverId);
  }

  updateDriverRoute(driverId: string, waypoints: Coordinate[]): void {
    spatialIndex.indexRoute(`route:${driverId}`, driverId, waypoints);
  }

  findRideshareMatches(
    pickup: Coordinate,
    dropoff: Coordinate,
    radiusKm = 1
  ): string[] {
    return spatialIndex.findRoutesIntersecting(pickup, dropoff, radiusKm);
  }

  updateFleetStats(drivers: DriverCandidate[]): void {
    if (drivers.length === 0) return;

    this.avgFleetEarnings =
      drivers.reduce((sum, d) => sum + d.totalEarningsToday, 0) /
      drivers.length;

    fairnessRL.updateFleetStats(drivers);
  }

  getDriverGuidance(
    drivers: DriverCandidate[]
  ): Map<string, { type: string; targetHex?: string }> {
    return fairnessRL.getGuidanceForIdleDrivers(drivers);
  }

  getHotspots(limit = 10) {
    return fairnessRL.getHotspots(limit);
  }

  getStats(): {
    spatial: ReturnType<typeof spatialIndex.getStats>;
    network: ReturnType<typeof networkGraph.getStats>;
    fairness: ReturnType<typeof fairnessRL.getStats>;
    batch: ReturnType<typeof batchMatcher.getStats>;
    avgFleetEarnings: number;
  } {
    return {
      spatial: spatialIndex.getStats(),
      network: networkGraph.getStats(),
      fairness: fairnessRL.getStats(),
      batch: batchMatcher.getStats(),
      avgFleetEarnings: this.avgFleetEarnings,
    };
  }

  async shutdown(): Promise<void> {
    batchMatcher.stopBatching();
    spatialIndex.clear();
    logger.info("Matching service shutdown");
  }
}

export const matchingService = new MatchingService();

export * from "./types.js";
export { spatialIndex } from "./spatial-index.js";
export { networkGraph } from "./network-graph.js";
export { scoringEngine } from "./scoring-engine.js";
export { fairnessRL } from "./fairness-rl.js";
export { batchMatcher } from "./batch-matcher.js";
