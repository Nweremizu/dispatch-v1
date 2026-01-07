import {
  Coordinate,
  DriverCandidate,
  RiderRequest,
  MatchCandidate,
  MatchFactors,
  EARTH_RADIUS_KM,
} from "./types.js";
import { networkGraph } from "./network-graph.js";

interface ScoringWeights {
  eta: number;
  bearing: number;
  rating: number;
  idleTime: number;
  fairness: number;
}

const DEFAULT_WEIGHTS: ScoringWeights = {
  eta: 0.6,
  bearing: 0.15,
  rating: 0.1,
  idleTime: 0.1,
  fairness: 0.05,
};

export class ScoringEngine {
  private weights: ScoringWeights;

  private readonly MAX_ETA_MINUTES = 15;
  private readonly MAX_IDLE_MINUTES = 60;
  private readonly BEARING_PENALTY_THRESHOLD = 90;
  private readonly MAX_BEARING_PENALTY = 0.5;

  constructor(weights: Partial<ScoringWeights> = {}) {
    this.weights = { ...DEFAULT_WEIGHTS, ...weights };
  }

  calculateBearing(from: Coordinate, to: Coordinate): number {
    const dLng = this.toRad(to.lng - from.lng);
    const lat1 = this.toRad(from.lat);
    const lat2 = this.toRad(to.lat);

    const x = Math.sin(dLng) * Math.cos(lat2);
    const y =
      Math.cos(lat1) * Math.sin(lat2) -
      Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);

    let bearing = Math.atan2(x, y);
    bearing = this.toDeg(bearing);
    return (bearing + 360) % 360;
  }

  calculateBearingFromUpdates(
    current: Coordinate,
    previous: Coordinate
  ): number {
    return this.calculateBearing(previous, current);
  }

  calculateBearingDifference(bearing1: number, bearing2: number): number {
    let diff = Math.abs(bearing1 - bearing2);
    if (diff > 180) {
      diff = 360 - diff;
    }
    return diff;
  }

  calculateBearingPenalty(driver: DriverCandidate, pickup: Coordinate): number {
    let driverBearing = driver.bearing;

    if (driver.previousLocation) {
      driverBearing = this.calculateBearingFromUpdates(
        driver.location,
        driver.previousLocation
      );
    }

    const bearingToPickup = this.calculateBearing(driver.location, pickup);
    const bearingDiff = this.calculateBearingDifference(
      driverBearing,
      bearingToPickup
    );

    if (bearingDiff <= this.BEARING_PENALTY_THRESHOLD) {
      return 0;
    }

    const excessAngle = bearingDiff - this.BEARING_PENALTY_THRESHOLD;
    const maxExcess = 180 - this.BEARING_PENALTY_THRESHOLD;
    return (excessAngle / maxExcess) * this.MAX_BEARING_PENALTY;
  }

  calculateETAScore(etaMinutes: number): number {
    if (etaMinutes <= 0) return 1;
    if (etaMinutes >= this.MAX_ETA_MINUTES) return 0;
    return 1 - etaMinutes / this.MAX_ETA_MINUTES;
  }

  calculateBearingScore(bearingPenalty: number): number {
    return 1 - bearingPenalty;
  }

  calculateRatingScore(rating: number): number {
    return Math.min(rating / 5, 1);
  }

  calculateIdleTimeScore(idleTimeSeconds: number): number {
    const idleMinutes = idleTimeSeconds / 60;
    if (idleMinutes >= this.MAX_IDLE_MINUTES) return 1;
    return idleMinutes / this.MAX_IDLE_MINUTES;
  }

  calculateFairnessScore(driver: DriverCandidate, avgEarnings: number): number {
    if (avgEarnings <= 0) return 0.5;

    const earningsRatio = driver.totalEarningsToday / avgEarnings;

    if (earningsRatio <= 0.5) return 1.0;
    if (earningsRatio >= 2.0) return 0.0;
    return 1 - (earningsRatio - 0.5) / 1.5;
  }

  scoreCandidate(
    driver: DriverCandidate,
    rider: RiderRequest,
    avgFleetEarnings: number = 0
  ): MatchCandidate {
    const etaToPickup =
      networkGraph.getETA(driver.location, rider.pickup) ||
      this.estimateETA(driver.location, rider.pickup);

    const etaToDropoff =
      networkGraph.getETA(rider.pickup, rider.dropoff) ||
      this.estimateETA(rider.pickup, rider.dropoff);

    const bearingPenalty = this.calculateBearingPenalty(driver, rider.pickup);

    let detourMinutes = 0;
    if (driver.currentRoute && driver.currentRoute.length > 0) {
      detourMinutes = this.calculateDetour(
        driver.location,
        driver.currentRoute,
        rider.pickup,
        rider.dropoff
      );
    }

    const factors: MatchFactors = {
      etaScore: this.calculateETAScore(etaToPickup),
      bearingScore: this.calculateBearingScore(bearingPenalty),
      ratingScore: this.calculateRatingScore(driver.rating),
      idleTimeScore: this.calculateIdleTimeScore(driver.idleTime),
      fairnessScore: this.calculateFairnessScore(driver, avgFleetEarnings),
      totalScore: 0,
    };

    factors.totalScore =
      factors.etaScore * this.weights.eta +
      factors.bearingScore * this.weights.bearing +
      factors.ratingScore * this.weights.rating +
      factors.idleTimeScore * this.weights.idleTime +
      factors.fairnessScore * this.weights.fairness;

    return {
      driver,
      etaToPickup,
      etaToDropoff,
      detourMinutes,
      bearingPenalty,
      score: factors.totalScore,
      factors,
    };
  }

  private calculateDetour(
    driverLocation: Coordinate,
    currentRoute: Coordinate[],
    pickup: Coordinate,
    dropoff: Coordinate
  ): number {
    const originalETA = this.calculateRouteETA(driverLocation, currentRoute);

    const routeWithPickup = this.insertIntoRoute(currentRoute, pickup, dropoff);
    const newETA = this.calculateRouteETA(driverLocation, routeWithPickup);

    return Math.max(0, newETA - originalETA);
  }

  private calculateRouteETA(
    start: Coordinate,
    waypoints: Coordinate[]
  ): number {
    let totalETA = 0;
    let current = start;

    for (const waypoint of waypoints) {
      totalETA +=
        networkGraph.getETA(current, waypoint) ||
        this.estimateETA(current, waypoint);
      current = waypoint;
    }

    return totalETA;
  }

  private insertIntoRoute(
    route: Coordinate[],
    pickup: Coordinate,
    dropoff: Coordinate
  ): Coordinate[] {
    let bestPickupIndex = 0;
    let bestDropoffIndex = 1;
    let minDetour = Infinity;

    for (let i = 0; i <= route.length; i++) {
      for (let j = i + 1; j <= route.length + 1; j++) {
        const newRoute = [
          ...route.slice(0, i),
          pickup,
          ...route.slice(i, j - 1),
          dropoff,
          ...route.slice(j - 1),
        ];

        const detour =
          this.calculateRouteETA({ lat: 0, lng: 0 }, newRoute) -
          this.calculateRouteETA({ lat: 0, lng: 0 }, route);

        if (detour < minDetour) {
          minDetour = detour;
          bestPickupIndex = i;
          bestDropoffIndex = j;
        }
      }
    }

    return [
      ...route.slice(0, bestPickupIndex),
      pickup,
      ...route.slice(bestPickupIndex, bestDropoffIndex - 1),
      dropoff,
      ...route.slice(bestDropoffIndex - 1),
    ];
  }

  verifyDetourConstraint(candidate: MatchCandidate): boolean {
    return candidate.detourMinutes <= candidate.driver.maxDetourMinutes;
  }

  private estimateETA(from: Coordinate, to: Coordinate): number {
    const distance = this.haversineDistance(from.lat, from.lng, to.lat, to.lng);
    const avgSpeedKmH = 30;
    return (distance / avgSpeedKmH) * 60;
  }

  private haversineDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ): number {
    const dLat = this.toRad(lat2 - lat1);
    const dLon = this.toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.toRad(lat1)) *
        Math.cos(this.toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_KM * c;
  }

  private toRad(deg: number): number {
    return deg * (Math.PI / 180);
  }

  private toDeg(rad: number): number {
    return rad * (180 / Math.PI);
  }

  updateWeights(newWeights: Partial<ScoringWeights>): void {
    this.weights = { ...this.weights, ...newWeights };

    const total = Object.values(this.weights).reduce((sum, w) => sum + w, 0);
    if (Math.abs(total - 1) > 0.01) {
      for (const key of Object.keys(this.weights) as (keyof ScoringWeights)[]) {
        this.weights[key] /= total;
      }
    }
  }

  getWeights(): ScoringWeights {
    return { ...this.weights };
  }
}

export const scoringEngine = new ScoringEngine();
