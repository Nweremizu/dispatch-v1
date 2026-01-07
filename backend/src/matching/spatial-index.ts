import {
  Coordinate,
  BoundingBox,
  DriverCandidate,
  EARTH_RADIUS_KM,
  METERS_PER_DEGREE_LAT,
} from "./types.js";

interface GridCell {
  id: string;
  bounds: BoundingBox;
  drivers: Set<string>;
  routes: Set<string>;
}

interface RouteEntry {
  routeId: string;
  driverId: string;
  cells: Set<string>;
  waypoints: Coordinate[];
}

export class SpatialIndex {
  private grid = new Map<string, GridCell>();
  private drivers = new Map<string, DriverCandidate>();
  private driverCells = new Map<string, string>();
  private invertedRouteIndex = new Map<string, Set<string>>();
  private routes = new Map<string, RouteEntry>();

  private readonly cellSizeKm: number;
  private readonly cellSizeDegLat: number;

  constructor(cellSizeKm = 0.5) {
    this.cellSizeKm = cellSizeKm;
    this.cellSizeDegLat = cellSizeKm / (METERS_PER_DEGREE_LAT / 1000);
  }

  private getCellId(lat: number, lng: number): string {
    const cellLat = Math.floor(lat / this.cellSizeDegLat);
    const cellLng = Math.floor(lng / this.getLngCellSize(lat));
    return `${cellLat}:${cellLng}`;
  }

  private getLngCellSize(lat: number): number {
    const metersPerDegreeLng =
      METERS_PER_DEGREE_LAT * Math.cos((lat * Math.PI) / 180);
    return this.cellSizeKm / (metersPerDegreeLng / 1000);
  }

  private getOrCreateCell(cellId: string, lat: number, _lng: number): GridCell {
    if (!this.grid.has(cellId)) {
      const [cellLat, cellLng] = cellId.split(":").map(Number);
      const lngSize = this.getLngCellSize(lat);

      this.grid.set(cellId, {
        id: cellId,
        bounds: {
          minLat: cellLat * this.cellSizeDegLat,
          maxLat: (cellLat + 1) * this.cellSizeDegLat,
          minLng: cellLng * lngSize,
          maxLng: (cellLng + 1) * lngSize,
        },
        drivers: new Set(),
        routes: new Set(),
      });
    }
    return this.grid.get(cellId)!;
  }

  updateDriver(driver: DriverCandidate): void {
    const { id, location } = driver;

    const oldCellId = this.driverCells.get(id);
    if (oldCellId) {
      const oldCell = this.grid.get(oldCellId);
      if (oldCell) {
        oldCell.drivers.delete(id);
      }
    }

    const newCellId = this.getCellId(location.lat, location.lng);
    const newCell = this.getOrCreateCell(newCellId, location.lat, location.lng);

    newCell.drivers.add(id);
    this.driverCells.set(id, newCellId);
    this.drivers.set(id, driver);
  }

  removeDriver(driverId: string): void {
    const cellId = this.driverCells.get(driverId);
    if (cellId) {
      const cell = this.grid.get(cellId);
      if (cell) {
        cell.drivers.delete(driverId);
      }
    }
    this.driverCells.delete(driverId);
    this.drivers.delete(driverId);
  }

  indexRoute(routeId: string, driverId: string, waypoints: Coordinate[]): void {
    this.removeRoute(routeId);

    const cells = new Set<string>();

    for (const point of waypoints) {
      const cellId = this.getCellId(point.lat, point.lng);
      cells.add(cellId);

      const cell = this.getOrCreateCell(cellId, point.lat, point.lng);
      cell.routes.add(routeId);

      if (!this.invertedRouteIndex.has(cellId)) {
        this.invertedRouteIndex.set(cellId, new Set());
      }
      this.invertedRouteIndex.get(cellId)!.add(routeId);
    }

    this.routes.set(routeId, { routeId, driverId, cells, waypoints });
  }

  removeRoute(routeId: string): void {
    const route = this.routes.get(routeId);
    if (!route) return;

    for (const cellId of route.cells) {
      const cell = this.grid.get(cellId);
      if (cell) {
        cell.routes.delete(routeId);
      }

      const routeSet = this.invertedRouteIndex.get(cellId);
      if (routeSet) {
        routeSet.delete(routeId);
      }
    }

    this.routes.delete(routeId);
  }

  querySquare(center: Coordinate, radiusKm: number): DriverCandidate[] {
    const bbox = this.createBoundingBox(center, radiusKm);
    return this.queryBoundingBox(bbox);
  }

  queryCircularNaive(center: Coordinate, radiusKm: number): DriverCandidate[] {
    const results: DriverCandidate[] = [];
    for (const driver of this.drivers.values()) {
      const dKm = this.haversineDistanceKm(
        center.lat,
        center.lng,
        driver.location.lat,
        driver.location.lng
      );
      if (dKm <= radiusKm) {
        results.push(driver);
      }
    }
    return results;
  }

  createBoundingBox(center: Coordinate, radiusKm: number): BoundingBox {
    const latDelta = radiusKm / (METERS_PER_DEGREE_LAT / 1000);
    const lngDelta =
      radiusKm /
      ((METERS_PER_DEGREE_LAT * Math.cos((center.lat * Math.PI) / 180)) / 1000);

    return {
      minLat: center.lat - latDelta,
      maxLat: center.lat + latDelta,
      minLng: center.lng - lngDelta,
      maxLng: center.lng + lngDelta,
    };
  }

  private toRad(deg: number): number {
    return (deg * Math.PI) / 180;
  }

  private haversineDistanceKm(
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

  queryBoundingBox(bbox: BoundingBox): DriverCandidate[] {
    const candidates: DriverCandidate[] = [];
    const visitedDrivers = new Set<string>();

    const minCellLat = Math.floor(bbox.minLat / this.cellSizeDegLat);
    const maxCellLat = Math.floor(bbox.maxLat / this.cellSizeDegLat);

    const centerLat = (bbox.minLat + bbox.maxLat) / 2;
    const lngSize = this.getLngCellSize(centerLat);
    const minCellLng = Math.floor(bbox.minLng / lngSize);
    const maxCellLng = Math.floor(bbox.maxLng / lngSize);

    for (let cellLat = minCellLat; cellLat <= maxCellLat; cellLat++) {
      for (let cellLng = minCellLng; cellLng <= maxCellLng; cellLng++) {
        const cellId = `${cellLat}:${cellLng}`;
        const cell = this.grid.get(cellId);

        if (!cell) continue;

        for (const driverId of cell.drivers) {
          if (visitedDrivers.has(driverId)) continue;
          visitedDrivers.add(driverId);

          const driver = this.drivers.get(driverId);
          if (!driver) continue;

          if (this.isInBoundingBox(driver.location, bbox)) {
            candidates.push(driver);
          }
        }
      }
    }

    return candidates;
  }

  findRoutesIntersecting(
    pickup: Coordinate,
    dropoff: Coordinate,
    radiusKm = 1
  ): string[] {
    const pickupCells = this.getCellsInRadius(pickup, radiusKm);
    const dropoffCells = this.getCellsInRadius(dropoff, radiusKm);

    const pickupRoutes = new Set<string>();
    const dropoffRoutes = new Set<string>();

    for (const cellId of pickupCells) {
      const routes = this.invertedRouteIndex.get(cellId);
      if (routes) {
        for (const routeId of routes) {
          pickupRoutes.add(routeId);
        }
      }
    }

    for (const cellId of dropoffCells) {
      const routes = this.invertedRouteIndex.get(cellId);
      if (routes) {
        for (const routeId of routes) {
          dropoffRoutes.add(routeId);
        }
      }
    }

    const intersection: string[] = [];
    for (const routeId of pickupRoutes) {
      if (dropoffRoutes.has(routeId)) {
        intersection.push(routeId);
      }
    }

    return intersection;
  }

  private getCellsInRadius(center: Coordinate, radiusKm: number): string[] {
    const cells: string[] = [];
    const bbox = this.createBoundingBox(center, radiusKm);

    const minCellLat = Math.floor(bbox.minLat / this.cellSizeDegLat);
    const maxCellLat = Math.floor(bbox.maxLat / this.cellSizeDegLat);

    const lngSize = this.getLngCellSize(center.lat);
    const minCellLng = Math.floor(bbox.minLng / lngSize);
    const maxCellLng = Math.floor(bbox.maxLng / lngSize);

    for (let cellLat = minCellLat; cellLat <= maxCellLat; cellLat++) {
      for (let cellLng = minCellLng; cellLng <= maxCellLng; cellLng++) {
        cells.push(`${cellLat}:${cellLng}`);
      }
    }

    return cells;
  }

  private isInBoundingBox(point: Coordinate, bbox: BoundingBox): boolean {
    return (
      point.lat >= bbox.minLat &&
      point.lat <= bbox.maxLat &&
      point.lng >= bbox.minLng &&
      point.lng <= bbox.maxLng
    );
  }

  getDriver(driverId: string): DriverCandidate | undefined {
    return this.drivers.get(driverId);
  }

  getRoute(routeId: string): RouteEntry | undefined {
    return this.routes.get(routeId);
  }

  getStats(): {
    totalDrivers: number;
    totalRoutes: number;
    totalCells: number;
    avgDriversPerCell: number;
  } {
    let totalDriversInCells = 0;
    let cellsWithDrivers = 0;

    for (const cell of this.grid.values()) {
      if (cell.drivers.size > 0) {
        totalDriversInCells += cell.drivers.size;
        cellsWithDrivers++;
      }
    }

    return {
      totalDrivers: this.drivers.size,
      totalRoutes: this.routes.size,
      totalCells: this.grid.size,
      avgDriversPerCell:
        cellsWithDrivers > 0 ? totalDriversInCells / cellsWithDrivers : 0,
    };
  }

  clear(): void {
    this.grid.clear();
    this.drivers.clear();
    this.driverCells.clear();
    this.invertedRouteIndex.clear();
    this.routes.clear();
  }
}

export const spatialIndex = new SpatialIndex();
