export interface Coordinate {
  lat: number;
  lng: number;
}

export interface BoundingBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface GraphNode {
  id: string;
  lat: number;
  lng: number;
  importance: number;
  edges: Map<string, GraphEdge>;
}

export interface GraphEdge {
  targetId: string;
  distance: number;
  baseTime: number;
  currentTime: number;
  trafficMultiplier: number;
  isOneWay: boolean;
}

export interface RiderRequest {
  id: string;
  userId: string;
  pickup: Coordinate;
  dropoff: Coordinate;
  requestedAt: number;
  maxWaitTime: number;
  passengers: number;
  preferences?: {
    vehicleType?: string;
    maxPrice?: number;
  };
}

export interface DriverCandidate {
  id: string;
  location: Coordinate;
  previousLocation?: Coordinate;
  bearing: number;
  speed: number;
  vehicleType: string;
  capacity: number;
  rating: number;
  idleTime: number;
  currentTripId?: string;
  currentRoute?: Coordinate[];
  maxDetourMinutes: number;
  totalEarningsToday: number;
  completedTripsToday: number;
}

export interface MatchCandidate {
  driver: DriverCandidate;
  etaToPickup: number;
  etaToDropoff: number;
  detourMinutes: number;
  bearingPenalty: number;
  score: number;
  factors: MatchFactors;
}

export interface MatchFactors {
  etaScore: number;
  bearingScore: number;
  ratingScore: number;
  idleTimeScore: number;
  fairnessScore: number;
  totalScore: number;
}

export interface MatchResult {
  success: boolean;
  rider: RiderRequest;
  match?: MatchCandidate;
  alternatives: MatchCandidate[];
  processingTimeMs: number;
  candidatesEvaluated: number;
  candidatesPruned: number;
}

export interface BatchMatchResult {
  matches: Array<{ riderId: string; driverId: string; score: number }>;
  unmatched: string[];
  totalUtility: number;
  processingTimeMs: number;
}

export interface RegionalValue {
  hexId: string;
  center: Coordinate;
  demandPrediction: number;
  supplyCount: number;
  avgEarnings: number;
  valueScore: number;
  neighbors: string[];
}

export interface H3Cell {
  id: string;
  resolution: number;
  center: Coordinate;
  boundary: Coordinate[];
}

export const EARTH_RADIUS_KM = 6371;
export const METERS_PER_DEGREE_LAT = 111320;
