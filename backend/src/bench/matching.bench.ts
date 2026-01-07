import {
  matchingService,
  spatialIndex,
  type DriverCandidate,
  type RiderRequest,
} from "../matching/index.js";
import { nowMs } from "../observability/metrics.js";
import { redisService } from "../services/redis.service.js";

type Stats = {
  count: number;
  sum: number;
  values: number[];
};

function makeStats(): Stats {
  return { count: 0, sum: 0, values: [] };
}

function record(stats: Stats, value: number) {
  stats.count++;
  stats.sum += value;
  stats.values.push(value);
}

function avg(stats: Stats): number {
  return stats.count ? stats.sum / stats.count : 0;
}

function p(stats: Stats, percentile: number): number {
  if (stats.values.length === 0) return 0;
  const sorted = [...stats.values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function randBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

async function main() {
  const drivers = parseInt(process.env.BENCH_DRIVERS || "10000", 10);
  const requests = parseInt(process.env.BENCH_REQUESTS || "10000", 10);

  const useRedisGeoCandidates =
    (process.env.MATCH_USE_REDIS_GEO || "true") !== "false";
  const seedRedisGeo = (process.env.BENCH_SEED_REDIS_GEO || "false") === "true";
  const redisSeedBatchSize = parseInt(
    process.env.BENCH_REDIS_SEED_BATCH || "500",
    10
  );

  const bounds = {
    minLat: parseFloat(process.env.BENCH_LAT_MIN || "6.4"),
    maxLat: parseFloat(process.env.BENCH_LAT_MAX || "6.6"),
    minLng: parseFloat(process.env.BENCH_LNG_MIN || "3.3"),
    maxLng: parseFloat(process.env.BENCH_LNG_MAX || "3.5"),
  };

  await matchingService.initialize();
  if (useRedisGeoCandidates || seedRedisGeo) {
    await redisService.initialize();
  }

  const seedStart = nowMs();
  const redisSeedBatch: Array<Promise<unknown>> = [];

  for (let i = 0; i < drivers; i++) {
    const driver: DriverCandidate = {
      id: `driver-${i}`,
      location: {
        lat: randBetween(bounds.minLat, bounds.maxLat),
        lng: randBetween(bounds.minLng, bounds.maxLng),
      },
      bearing: Math.random() * 360,
      speed: 0,
      vehicleType: "standard",
      capacity: 4,
      rating: 4.0 + Math.random(),
      idleTime: Math.floor(Math.random() * 600),
      maxDetourMinutes: 15,
      totalEarningsToday: Math.random() * 100,
      completedTripsToday: Math.floor(Math.random() * 20),
    };

    matchingService.updateDriverLocation(driver);

    if (seedRedisGeo) {
      redisSeedBatch.push(
        redisService.updateRiderLocation({
          riderId: driver.id,
          latitude: driver.location.lat,
          longitude: driver.location.lng,
          timestamp: Date.now(),
        })
      );

      if (redisSeedBatch.length >= redisSeedBatchSize) {
        await Promise.all(redisSeedBatch);
        redisSeedBatch.length = 0;
      }
    }
  }

  if (seedRedisGeo && redisSeedBatch.length) {
    await Promise.all(redisSeedBatch);
    redisSeedBatch.length = 0;
  }

  const seedMs = nowMs() - seedStart;

  const total = makeStats();
  const square = makeStats();
  const redis = makeStats();
  const merge = makeStats();
  const score = makeStats();
  const verify = makeStats();

  const runStart = nowMs();
  let matched = 0;

  for (let i = 0; i < requests; i++) {
    const req: RiderRequest = {
      id: `req-${i}`,
      userId: `user-${i}`,
      pickup: {
        lat: randBetween(bounds.minLat, bounds.maxLat),
        lng: randBetween(bounds.minLng, bounds.maxLng),
      },
      dropoff: {
        lat: randBetween(bounds.minLat, bounds.maxLat),
        lng: randBetween(bounds.minLng, bounds.maxLng),
      },
      requestedAt: Date.now(),
      maxWaitTime: 10,
      passengers: 1,
    };

    const res = await matchingService.findMatchAudited(req);
    if (res.success) matched++;

    record(total, res.audit.totalMs);
    record(square, res.audit.squareQueryMs);
    record(redis, res.audit.redisGeoMs);
    record(merge, res.audit.mergeFilterMs);
    record(score, res.audit.scoreRankMs);
    record(verify, res.audit.verifyMs);
  }

  const runMs = nowMs() - runStart;

  const pruningSamples = Math.min(1000, requests);
  const pruningStart = nowMs();
  let squareMs = 0;
  let circleMs = 0;
  let squareCount = 0;
  let circleCount = 0;

  for (let i = 0; i < pruningSamples; i++) {
    const center = {
      lat: randBetween(bounds.minLat, bounds.maxLat),
      lng: randBetween(bounds.minLng, bounds.maxLng),
    };
    const radiusKm = 5;

    const a0 = nowMs();
    const sq = spatialIndex.querySquare(center, radiusKm);
    squareMs += nowMs() - a0;
    squareCount += sq.length;

    const b0 = nowMs();
    const circ = spatialIndex.queryCircularNaive(center, radiusKm);
    circleMs += nowMs() - b0;
    circleCount += circ.length;
  }

  const pruningTotalMs = nowMs() - pruningStart;

  console.log("=== Dispatch-V1 Matching Benchmark (Baseline) ===");
  console.log(`Seeded drivers: ${drivers} in ${seedMs.toFixed(1)}ms`);
  console.log(
    `Requests: ${requests}, matched: ${matched} (${(
      (matched / requests) *
      100
    ).toFixed(1)}%)`
  );
  console.log("");
  console.log("Target: avg < 400ms per match (10k scale)");
  console.log(
    `Total wall time: ${runMs.toFixed(1)}ms (avg ${(runMs / requests).toFixed(
      3
    )}ms/request)`
  );
  console.log(
    `Audited per-request total: avg ${avg(total).toFixed(3)}ms, p95 ${p(
      total,
      95
    ).toFixed(3)}ms, p99 ${p(total, 99).toFixed(3)}ms`
  );
  console.log("");
  console.log("Segmented latency (avg ms per request):");
  console.log(`- square query: ${avg(square).toFixed(3)}`);
  console.log(
    `- redis geo:    ${avg(redis).toFixed(
      3
    )} (disable with MATCH_USE_REDIS_GEO=false)`
  );
  console.log(`- merge/filter: ${avg(merge).toFixed(3)}`);
  console.log(`- score/rank:   ${avg(score).toFixed(3)}`);
  console.log(`- verify:       ${avg(verify).toFixed(3)}`);
  console.log("");
  console.log("Pruning efficiency (Square vs Naive Circular):");
  console.log(
    `- samples: ${pruningSamples}, timing wall: ${pruningTotalMs.toFixed(1)}ms`
  );
  console.log(
    `- square total: ${squareMs.toFixed(1)}ms, avg candidates: ${(
      squareCount / pruningSamples
    ).toFixed(1)}`
  );
  console.log(
    `- circle total: ${circleMs.toFixed(1)}ms, avg candidates: ${(
      circleCount / pruningSamples
    ).toFixed(1)}`
  );
  console.log(
    `- speedup: ${(circleMs / Math.max(squareMs, 0.0001)).toFixed(2)}x`
  );

  await matchingService.shutdown();
  await redisService.shutdown();
}

main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err);
    try {
      await matchingService.shutdown();
      await redisService.shutdown();
    } catch {
      // ignore shutdown errors
    }
    process.exit(1);
  });
