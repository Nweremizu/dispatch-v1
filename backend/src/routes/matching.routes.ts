import { FastifyInstance } from "fastify";
import {
  matchingService,
  RiderRequest,
  DriverCandidate,
} from "../matching/index.js";

interface MatchRequestBody {
  riderId: string;
  userId: string;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  passengers?: number;
  maxWaitTime?: number;
  preferences?: {
    vehicleType?: string;
    maxPrice?: number;
  };
}

interface BatchMatchRequestBody {
  requests: MatchRequestBody[];
}

interface DriverUpdateBody {
  id: string;
  lat: number;
  lng: number;
  bearing?: number;
  speed?: number;
  vehicleType?: string;
  capacity?: number;
  rating?: number;
  idleTime?: number;
  currentTripId?: string;
  maxDetourMinutes?: number;
  totalEarningsToday?: number;
  completedTripsToday?: number;
}

export async function matchingRoutes(fastify: FastifyInstance): Promise<void> {
  await matchingService.initialize();

  fastify.post<{ Body: MatchRequestBody }>("/match", async (request, reply) => {
    const {
      riderId,
      userId,
      pickup,
      dropoff,
      passengers = 1,
      maxWaitTime = 10,
      preferences,
    } = request.body;

    if (!pickup?.lat || !pickup?.lng || !dropoff?.lat || !dropoff?.lng) {
      return reply
        .status(400)
        .send({ error: "Invalid pickup or dropoff coordinates" });
    }

    const riderRequest: RiderRequest = {
      id: riderId || `req-${Date.now()}`,
      userId,
      pickup,
      dropoff,
      requestedAt: Date.now(),
      maxWaitTime,
      passengers,
      preferences,
    };

    const result = await matchingService.findMatch(riderRequest);

    return {
      success: result.success,
      match: result.match
        ? {
            driverId: result.match.driver.id,
            etaMinutes: Math.round(result.match.etaToPickup),
            tripDurationMinutes: Math.round(result.match.etaToDropoff),
            score: result.match.score.toFixed(3),
            factors: result.match.factors,
          }
        : null,
      alternatives: result.alternatives.slice(0, 3).map((alt) => ({
        driverId: alt.driver.id,
        etaMinutes: Math.round(alt.etaToPickup),
        score: alt.score.toFixed(3),
      })),
      stats: {
        processingTimeMs: result.processingTimeMs,
        candidatesEvaluated: result.candidatesEvaluated,
        candidatesPruned: result.candidatesPruned,
      },
    };
  });

  fastify.post<{ Body: BatchMatchRequestBody }>(
    "/match/batch",
    async (request, reply) => {
      const { requests } = request.body;

      if (!requests || !Array.isArray(requests) || requests.length === 0) {
        return reply.status(400).send({ error: "Invalid batch request" });
      }

      const riderRequests: RiderRequest[] = requests.map((req, idx) => ({
        id: req.riderId || `batch-${Date.now()}-${idx}`,
        userId: req.userId,
        pickup: req.pickup,
        dropoff: req.dropoff,
        requestedAt: Date.now(),
        maxWaitTime: req.maxWaitTime || 10,
        passengers: req.passengers || 1,
        preferences: req.preferences,
      }));

      const result = await matchingService.findBatchMatches(riderRequests);

      return {
        matches: result.matches,
        unmatched: result.unmatched,
        totalUtility: result.totalUtility.toFixed(3),
        processingTimeMs: result.processingTimeMs,
        matchRate:
          ((result.matches.length / requests.length) * 100).toFixed(1) + "%",
      };
    }
  );

  fastify.post<{ Body: DriverUpdateBody }>(
    "/drivers/location",
    async (request) => {
      const body = request.body;

      const driver: DriverCandidate = {
        id: body.id,
        location: { lat: body.lat, lng: body.lng },
        bearing: body.bearing || 0,
        speed: body.speed || 0,
        vehicleType: body.vehicleType || "standard",
        capacity: body.capacity || 4,
        rating: body.rating || 4.5,
        idleTime: body.idleTime || 0,
        currentTripId: body.currentTripId,
        maxDetourMinutes: body.maxDetourMinutes || 15,
        totalEarningsToday: body.totalEarningsToday || 0,
        completedTripsToday: body.completedTripsToday || 0,
      };

      matchingService.updateDriverLocation(driver);

      return { success: true };
    }
  );

  fastify.delete<{ Params: { driverId: string } }>(
    "/drivers/:driverId",
    async (request) => {
      matchingService.removeDriver(request.params.driverId);
      return { success: true };
    }
  );

  fastify.get("/match/hotspots", async () => {
    const hotspots = matchingService.getHotspots(10);
    return {
      hotspots: hotspots.map((h) => ({
        id: h.hexId,
        center: h.center,
        demandScore: h.valueScore.toFixed(3),
        predictedDemand: h.demandPrediction.toFixed(1),
        currentSupply: h.supplyCount.toFixed(1),
      })),
    };
  });

  fastify.get("/match/stats", async () => {
    return matchingService.getStats();
  });

  fastify.post<{ Body: { drivers: DriverUpdateBody[] } }>(
    "/drivers/guidance",
    async (request) => {
      const drivers: DriverCandidate[] = request.body.drivers.map((d) => ({
        id: d.id,
        location: { lat: d.lat, lng: d.lng },
        bearing: d.bearing || 0,
        speed: d.speed || 0,
        vehicleType: d.vehicleType || "standard",
        capacity: d.capacity || 4,
        rating: d.rating || 4.5,
        idleTime: d.idleTime || 0,
        currentTripId: d.currentTripId,
        maxDetourMinutes: d.maxDetourMinutes || 15,
        totalEarningsToday: d.totalEarningsToday || 0,
        completedTripsToday: d.completedTripsToday || 0,
      }));

      const guidance = matchingService.getDriverGuidance(drivers);

      const result: Record<string, { action: string; targetHex?: string }> = {};
      for (const [driverId, action] of guidance) {
        result[driverId] = { action: action.type, targetHex: action.targetHex };
      }

      return { guidance: result };
    }
  );

  fastify.post<{
    Body: {
      pickup: { lat: number; lng: number };
      dropoff: { lat: number; lng: number };
      radiusKm?: number;
    };
  }>("/match/rideshare", async (request) => {
    const { pickup, dropoff, radiusKm = 1 } = request.body;

    const matchingRoutes = matchingService.findRideshareMatches(
      pickup,
      dropoff,
      radiusKm
    );

    return {
      potentialMatches: matchingRoutes.length,
      routeIds: matchingRoutes,
    };
  });

  fastify.addHook("onClose", async () => {
    await matchingService.shutdown();
  });
}
