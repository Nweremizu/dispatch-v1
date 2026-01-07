import {
  Coordinate,
  DriverCandidate,
  RegionalValue,
  EARTH_RADIUS_KM,
} from "./types.js";
import { logger } from "../utils/logger.js";

interface HexCell {
  id: string;
  center: Coordinate;
  level: number;
  value: number;
  demandHistory: number[];
  supplyHistory: number[];
  neighbors: string[];
}

interface DriverState {
  driverId: string;
  currentHex: string;
  earnings: number;
  completedTrips: number;
  idleTime: number;
  fairnessScore: number;
}

interface FMRLAction {
  type: "stay" | "relocate";
  targetHex?: string;
  expectedValue: number;
}

interface QTableEntry {
  state: string;
  action: string;
  value: number;
  visits: number;
}

export class FairnessRL {
  private quadGrid = new Map<string, HexCell>();
  private driverStates = new Map<string, DriverState>();
  private qTable = new Map<string, QTableEntry>();

  private readonly QUAD_CELL_SIZE_KM = 2;
  private readonly LEARNING_RATE = 0.1;
  private readonly DISCOUNT_FACTOR = 0.95;
  private readonly EXPLORATION_RATE = 0.15;
  private readonly FAIRNESS_WEIGHT = 0.3;
  private readonly EFFICIENCY_WEIGHT = 0.7;

  private avgFleetEarnings = 0;

  initializeGrid(bounds: {
    minLat: number;
    maxLat: number;
    minLng: number;
    maxLng: number;
  }): void {
    const latStep = this.QUAD_CELL_SIZE_KM / 111;
    const avgLat = (bounds.minLat + bounds.maxLat) / 2;
    const lngStep =
      this.QUAD_CELL_SIZE_KM / (111 * Math.cos((avgLat * Math.PI) / 180));

    let cellId = 0;
    for (let lat = bounds.minLat; lat < bounds.maxLat; lat += latStep) {
      for (let lng = bounds.minLng; lng < bounds.maxLng; lng += lngStep) {
        const id = `quad_${cellId++}`;
        this.quadGrid.set(id, {
          id,
          center: { lat: lat + latStep / 2, lng: lng + lngStep / 2 },
          level: 0,
          value: 0.5,
          demandHistory: [],
          supplyHistory: [],
          neighbors: [],
        });
      }
    }

    this.computeNeighbors();
    logger.info({ cells: this.quadGrid.size }, "FMRL grid initialized");
  }

  private computeNeighbors(): void {
    const cells = Array.from(this.quadGrid.values());

    for (const cell of cells) {
      cell.neighbors = cells
        .filter((other) => {
          if (other.id === cell.id) return false;
          const dist = this.haversineDistance(
            cell.center.lat,
            cell.center.lng,
            other.center.lat,
            other.center.lng
          );
          return dist <= this.QUAD_CELL_SIZE_KM * 1.5;
        })
        .map((c) => c.id);
    }
  }

  getCellForLocation(coord: Coordinate): HexCell | null {
    let nearestCell: HexCell | null = null;
    let minDist = Infinity;

    for (const cell of this.quadGrid.values()) {
      const dist = this.haversineDistance(
        coord.lat,
        coord.lng,
        cell.center.lat,
        cell.center.lng
      );
      if (dist < minDist) {
        minDist = dist;
        nearestCell = cell;
      }
    }

    return nearestCell;
  }

  updateDriverState(driver: DriverCandidate): void {
    const cell = this.getCellForLocation(driver.location);
    if (!cell) return;

    const currentState = this.driverStates.get(driver.id);
    const previousHex = currentState?.currentHex;

    const fairnessScore = this.calculateDriverFairness(driver);

    this.driverStates.set(driver.id, {
      driverId: driver.id,
      currentHex: cell.id,
      earnings: driver.totalEarningsToday,
      completedTrips: driver.completedTripsToday,
      idleTime: driver.idleTime,
      fairnessScore,
    });

    if (previousHex && previousHex !== cell.id) {
      this.updateQValue(previousHex, cell.id, fairnessScore);
    }
  }

  private calculateDriverFairness(driver: DriverCandidate): number {
    if (this.avgFleetEarnings <= 0) return 0.5;

    const ratio = driver.totalEarningsToday / this.avgFleetEarnings;
    return Math.max(0, Math.min(1, 1 - Math.abs(ratio - 1)));
  }

  updateFleetStats(drivers: DriverCandidate[]): void {
    if (drivers.length === 0) return;

    const totalEarnings = drivers.reduce(
      (sum, d) => sum + d.totalEarningsToday,
      0
    );
    this.avgFleetEarnings = totalEarnings / drivers.length;

    const cellSupply = new Map<string, number>();
    for (const driver of drivers) {
      const cell = this.getCellForLocation(driver.location);
      if (cell) {
        cellSupply.set(cell.id, (cellSupply.get(cell.id) || 0) + 1);
      }
    }

    for (const [cellId, count] of cellSupply) {
      const cell = this.quadGrid.get(cellId);
      if (cell) {
        cell.supplyHistory.push(count);
        if (cell.supplyHistory.length > 24) {
          cell.supplyHistory.shift();
        }
      }
    }
  }

  recordDemand(coord: Coordinate): void {
    const cell = this.getCellForLocation(coord);
    if (!cell) return;

    const currentDemand =
      cell.demandHistory[cell.demandHistory.length - 1] || 0;
    cell.demandHistory[cell.demandHistory.length - 1] = currentDemand + 1;
  }

  updateDemandWindow(): void {
    for (const cell of this.quadGrid.values()) {
      cell.demandHistory.push(0);
      if (cell.demandHistory.length > 24) {
        cell.demandHistory.shift();
      }
    }

    this.updateCellValues();
  }

  private updateCellValues(): void {
    for (const cell of this.quadGrid.values()) {
      const avgDemand = this.average(cell.demandHistory);
      const avgSupply = this.average(cell.supplyHistory);

      const demandSupplyRatio =
        avgSupply > 0 ? avgDemand / avgSupply : avgDemand;
      const normalizedRatio = Math.min(demandSupplyRatio / 5, 1);

      cell.value = 0.7 * cell.value + 0.3 * normalizedRatio;
    }

    this.smoothRegionalValues();
  }

  private smoothRegionalValues(): void {
    const newValues = new Map<string, number>();

    for (const cell of this.quadGrid.values()) {
      let neighborSum = 0;
      for (const neighborId of cell.neighbors) {
        const neighbor = this.quadGrid.get(neighborId);
        if (neighbor) {
          neighborSum += neighbor.value;
        }
      }

      const neighborAvg =
        cell.neighbors.length > 0
          ? neighborSum / cell.neighbors.length
          : cell.value;

      newValues.set(cell.id, 0.6 * cell.value + 0.4 * neighborAvg);
    }

    for (const [id, value] of newValues) {
      const cell = this.quadGrid.get(id);
      if (cell) {
        cell.value = value;
      }
    }
  }

  getRecommendedAction(driver: DriverCandidate): FMRLAction {
    const currentCell = this.getCellForLocation(driver.location);
    if (!currentCell) {
      return { type: "stay", expectedValue: 0 };
    }

    if (Math.random() < this.EXPLORATION_RATE) {
      return this.exploreAction(currentCell, driver);
    }

    return this.exploitAction(currentCell, driver);
  }

  private exploreAction(
    currentCell: HexCell,
    _driver: DriverCandidate
  ): FMRLAction {
    if (currentCell.neighbors.length === 0) {
      return { type: "stay", expectedValue: currentCell.value };
    }

    const randomNeighbor =
      currentCell.neighbors[
        Math.floor(Math.random() * currentCell.neighbors.length)
      ];

    const neighborCell = this.quadGrid.get(randomNeighbor);
    if (!neighborCell) {
      return { type: "stay", expectedValue: currentCell.value };
    }

    return {
      type: "relocate",
      targetHex: randomNeighbor,
      expectedValue: neighborCell.value,
    };
  }

  private exploitAction(
    currentCell: HexCell,
    driver: DriverCandidate
  ): FMRLAction {
    const state = this.getStateKey(currentCell.id, driver);

    let bestAction: FMRLAction = {
      type: "stay",
      expectedValue: currentCell.value,
    };
    let bestValue = this.getQValue(state, "stay");

    for (const neighborId of currentCell.neighbors) {
      const neighborCell = this.quadGrid.get(neighborId);
      if (!neighborCell) continue;

      const actionKey = `relocate_${neighborId}`;
      const qValue = this.getQValue(state, actionKey);

      const fairnessAdjustedValue = this.adjustForFairness(qValue, driver);

      if (fairnessAdjustedValue > bestValue) {
        bestValue = fairnessAdjustedValue;
        bestAction = {
          type: "relocate",
          targetHex: neighborId,
          expectedValue: neighborCell.value,
        };
      }
    }

    return bestAction;
  }

  private adjustForFairness(value: number, driver: DriverCandidate): number {
    const fairnessBonus = this.calculateDriverFairness(driver);
    return (
      this.EFFICIENCY_WEIGHT * value + this.FAIRNESS_WEIGHT * fairnessBonus
    );
  }

  private getStateKey(cellId: string, driver: DriverCandidate): string {
    const timeSlot = Math.floor(new Date().getHours() / 4);
    const earningsBucket = Math.floor(driver.totalEarningsToday / 50);
    return `${cellId}_t${timeSlot}_e${earningsBucket}`;
  }

  private getQValue(state: string, action: string): number {
    const key = `${state}:${action}`;
    return this.qTable.get(key)?.value || 0;
  }

  private updateQValue(fromCell: string, toCell: string, reward: number): void {
    const state = fromCell;
    const action = `relocate_${toCell}`;
    const key = `${state}:${action}`;

    const currentEntry = this.qTable.get(key) || {
      state,
      action,
      value: 0,
      visits: 0,
    };

    const nextCell = this.quadGrid.get(toCell);
    const maxNextQ = nextCell
      ? Math.max(
          nextCell.value,
          ...nextCell.neighbors.map((n) => this.quadGrid.get(n)?.value || 0)
        )
      : 0;

    const newValue =
      currentEntry.value +
      this.LEARNING_RATE *
        (reward + this.DISCOUNT_FACTOR * maxNextQ - currentEntry.value);

    this.qTable.set(key, {
      ...currentEntry,
      value: newValue,
      visits: currentEntry.visits + 1,
    });
  }

  predictFutureImpact(
    driver: DriverCandidate,
    targetCell: string
  ): { futureValue: number; fairnessImpact: number } {
    const cell = this.quadGrid.get(targetCell);
    if (!cell) {
      return { futureValue: 0, fairnessImpact: 0 };
    }

    const avgSupply = this.average(cell.supplyHistory);
    const avgDemand = this.average(cell.demandHistory);

    const newSupply = avgSupply + 1;
    const expectedTrips = avgDemand / newSupply;
    const futureValue = expectedTrips * cell.value;

    const currentFairness = this.calculateDriverFairness(driver);
    const projectedEarnings = driver.totalEarningsToday + futureValue * 10;
    const projectedDriver = {
      ...driver,
      totalEarningsToday: projectedEarnings,
    };
    const projectedFairness = this.calculateDriverFairness(projectedDriver);

    return {
      futureValue,
      fairnessImpact: projectedFairness - currentFairness,
    };
  }

  getGuidanceForIdleDrivers(
    drivers: DriverCandidate[]
  ): Map<string, FMRLAction> {
    const guidance = new Map<string, FMRLAction>();

    const idleDrivers = drivers.filter(
      (d) => !d.currentTripId && d.idleTime > 300
    );

    for (const driver of idleDrivers) {
      const action = this.getRecommendedAction(driver);
      guidance.set(driver.id, action);
    }

    return guidance;
  }

  getRegionalValues(): RegionalValue[] {
    return Array.from(this.quadGrid.values()).map((cell) => ({
      hexId: cell.id,
      center: cell.center,
      demandPrediction: this.average(cell.demandHistory),
      supplyCount: this.average(cell.supplyHistory),
      avgEarnings: cell.value * 10,
      valueScore: cell.value,
      neighbors: cell.neighbors,
    }));
  }

  getHotspots(limit = 10): RegionalValue[] {
    return this.getRegionalValues()
      .sort((a, b) => b.valueScore - a.valueScore)
      .slice(0, limit);
  }

  private average(arr: number[]): number {
    if (arr.length === 0) return 0;
    return arr.reduce((sum, n) => sum + n, 0) / arr.length;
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

  getStats(): {
    gridCells: number;
    trackedDrivers: number;
    qTableEntries: number;
    avgFleetEarnings: number;
  } {
    return {
      gridCells: this.quadGrid.size,
      trackedDrivers: this.driverStates.size,
      qTableEntries: this.qTable.size,
      avgFleetEarnings: this.avgFleetEarnings,
    };
  }
}

export const fairnessRL = new FairnessRL();
