import { Coordinate, GraphNode, GraphEdge, EARTH_RADIUS_KM } from "./types.js";
import { logger } from "../utils/logger.js";

interface PriorityQueueItem {
  nodeId: string;
  priority: number;
}

class MinHeap {
  private heap: PriorityQueueItem[] = [];

  push(item: PriorityQueueItem): void {
    this.heap.push(item);
    this.bubbleUp(this.heap.length - 1);
  }

  pop(): PriorityQueueItem | undefined {
    if (this.heap.length === 0) return undefined;
    const min = this.heap[0];
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.bubbleDown(0);
    }
    return min;
  }

  isEmpty(): boolean {
    return this.heap.length === 0;
  }

  private bubbleUp(index: number): void {
    while (index > 0) {
      const parentIndex = Math.floor((index - 1) / 2);
      if (this.heap[parentIndex].priority <= this.heap[index].priority) break;
      [this.heap[parentIndex], this.heap[index]] = [
        this.heap[index],
        this.heap[parentIndex],
      ];
      index = parentIndex;
    }
  }

  private bubbleDown(index: number): void {
    const length = this.heap.length;
    while (true) {
      const leftChild = 2 * index + 1;
      const rightChild = 2 * index + 2;
      let smallest = index;

      if (
        leftChild < length &&
        this.heap[leftChild].priority < this.heap[smallest].priority
      ) {
        smallest = leftChild;
      }
      if (
        rightChild < length &&
        this.heap[rightChild].priority < this.heap[smallest].priority
      ) {
        smallest = rightChild;
      }
      if (smallest === index) break;
      [this.heap[index], this.heap[smallest]] = [
        this.heap[smallest],
        this.heap[index],
      ];
      index = smallest;
    }
  }
}

interface CHShortcut {
  from: string;
  to: string;
  via: string;
  distance: number;
  time: number;
}

interface PathResult {
  path: string[];
  distance: number;
  time: number;
  nodesExplored: number;
}

export class NetworkGraph {
  private nodes = new Map<string, GraphNode>();
  private nodeIndex = new Map<string, string[]>();
  private shortcuts = new Map<string, CHShortcut[]>();
  private nodeRank = new Map<string, number>();

  private readonly INDEX_CELL_SIZE = 0.01;

  addNode(node: GraphNode): void {
    this.nodes.set(node.id, node);
    this.indexNode(node);
  }

  private indexNode(node: GraphNode): void {
    const cellId = this.getIndexCell(node.lat, node.lng);
    if (!this.nodeIndex.has(cellId)) {
      this.nodeIndex.set(cellId, []);
    }
    this.nodeIndex.get(cellId)!.push(node.id);
  }

  private getIndexCell(lat: number, lng: number): string {
    const cellLat = Math.floor(lat / this.INDEX_CELL_SIZE);
    const cellLng = Math.floor(lng / this.INDEX_CELL_SIZE);
    return `${cellLat}:${cellLng}`;
  }

  addEdge(
    fromId: string,
    toId: string,
    edge: Omit<GraphEdge, "targetId">
  ): void {
    const fromNode = this.nodes.get(fromId);
    if (!fromNode) return;

    fromNode.edges.set(toId, { ...edge, targetId: toId });
  }

  findNearestNode(coord: Coordinate): GraphNode | null {
    const cellId = this.getIndexCell(coord.lat, coord.lng);
    const cellsToCheck = this.getNeighborCells(cellId);

    let nearestNode: GraphNode | null = null;
    let minDistance = Infinity;

    for (const cell of cellsToCheck) {
      const nodeIds = this.nodeIndex.get(cell) || [];
      for (const nodeId of nodeIds) {
        const node = this.nodes.get(nodeId);
        if (!node) continue;

        const distance = this.haversineDistance(
          coord.lat,
          coord.lng,
          node.lat,
          node.lng
        );

        if (distance < minDistance) {
          minDistance = distance;
          nearestNode = node;
        }
      }
    }

    return nearestNode;
  }

  private getNeighborCells(cellId: string): string[] {
    const [lat, lng] = cellId.split(":").map(Number);
    const cells: string[] = [];

    for (let dLat = -1; dLat <= 1; dLat++) {
      for (let dLng = -1; dLng <= 1; dLng++) {
        cells.push(`${lat + dLat}:${lng + dLng}`);
      }
    }

    return cells;
  }

  aStarSearch(startId: string, goalId: string): PathResult | null {
    const startNode = this.nodes.get(startId);
    const goalNode = this.nodes.get(goalId);

    if (!startNode || !goalNode) return null;

    const openSet = new MinHeap();
    const cameFrom = new Map<string, string>();
    const gScore = new Map<string, number>();
    const fScore = new Map<string, number>();
    const closedSet = new Set<string>();

    gScore.set(startId, 0);
    fScore.set(startId, this.heuristic(startNode, goalNode));
    openSet.push({ nodeId: startId, priority: fScore.get(startId)! });

    let nodesExplored = 0;

    while (!openSet.isEmpty()) {
      const current = openSet.pop()!;
      nodesExplored++;

      if (current.nodeId === goalId) {
        return this.reconstructPath(
          cameFrom,
          goalId,
          gScore.get(goalId)!,
          nodesExplored
        );
      }

      if (closedSet.has(current.nodeId)) continue;
      closedSet.add(current.nodeId);

      const currentNode = this.nodes.get(current.nodeId);
      if (!currentNode) continue;

      for (const [neighborId, edge] of currentNode.edges) {
        if (closedSet.has(neighborId)) continue;

        const tentativeG =
          (gScore.get(current.nodeId) || Infinity) + edge.currentTime;

        if (tentativeG < (gScore.get(neighborId) || Infinity)) {
          cameFrom.set(neighborId, current.nodeId);
          gScore.set(neighborId, tentativeG);

          const neighborNode = this.nodes.get(neighborId);
          if (neighborNode) {
            const f = tentativeG + this.heuristic(neighborNode, goalNode);
            fScore.set(neighborId, f);
            openSet.push({ nodeId: neighborId, priority: f });
          }
        }
      }
    }

    return null;
  }

  private heuristic(from: GraphNode, to: GraphNode): number {
    const distance = this.haversineDistance(from.lat, from.lng, to.lat, to.lng);
    const avgSpeedKmH = 40;
    return (distance / avgSpeedKmH) * 60;
  }

  private reconstructPath(
    cameFrom: Map<string, string>,
    current: string,
    totalTime: number,
    nodesExplored: number
  ): PathResult {
    const path: string[] = [current];
    let distance = 0;

    while (cameFrom.has(current)) {
      const prev = cameFrom.get(current)!;
      const prevNode = this.nodes.get(prev);
      const currentNode = this.nodes.get(current);

      if (prevNode && currentNode) {
        distance += this.haversineDistance(
          prevNode.lat,
          prevNode.lng,
          currentNode.lat,
          currentNode.lng
        );
      }

      current = prev;
      path.unshift(current);
    }

    return { path, distance, time: totalTime, nodesExplored };
  }

  buildContractionHierarchy(): void {
    logger.info("Building contraction hierarchy...");
    const startTime = Date.now();

    const nodeImportance = new Map<string, number>();

    for (const [nodeId] of this.nodes) {
      const importance = this.calculateNodeImportance(nodeId);
      nodeImportance.set(nodeId, importance);
    }

    const sortedNodes = Array.from(nodeImportance.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([nodeId]) => nodeId);

    for (let rank = 0; rank < sortedNodes.length; rank++) {
      const nodeId = sortedNodes[rank];
      this.nodeRank.set(nodeId, rank);
      this.contractNode(nodeId, rank);
    }

    logger.info(
      { durationMs: Date.now() - startTime, shortcuts: this.shortcuts.size },
      "Contraction hierarchy built"
    );
  }

  private calculateNodeImportance(nodeId: string): number {
    const node = this.nodes.get(nodeId);
    if (!node) return Infinity;

    const edgeDifference = this.estimateShortcuts(nodeId) - node.edges.size;
    const contractedNeighbors = 0;
    const nodeLevel = node.importance || 0;

    return edgeDifference + contractedNeighbors + nodeLevel;
  }

  private estimateShortcuts(nodeId: string): number {
    const node = this.nodes.get(nodeId);
    if (!node) return 0;

    let shortcuts = 0;
    const neighbors = Array.from(node.edges.keys());

    for (let i = 0; i < neighbors.length; i++) {
      for (let j = i + 1; j < neighbors.length; j++) {
        const edge1 = node.edges.get(neighbors[i]);
        const edge2 = node.edges.get(neighbors[j]);

        if (edge1 && edge2) {
          const shortcutTime = edge1.currentTime + edge2.currentTime;
          const directPath = this.findDirectPath(
            neighbors[i],
            neighbors[j],
            nodeId
          );

          if (!directPath || directPath > shortcutTime) {
            shortcuts++;
          }
        }
      }
    }

    return shortcuts;
  }

  private findDirectPath(
    fromId: string,
    toId: string,
    _excludeId: string
  ): number | null {
    const fromNode = this.nodes.get(fromId);
    if (!fromNode) return null;

    const edge = fromNode.edges.get(toId);
    if (edge) return edge.currentTime;

    return null;
  }

  private contractNode(nodeId: string, rank: number): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;

    const neighbors = Array.from(node.edges.entries());

    for (let i = 0; i < neighbors.length; i++) {
      for (let j = 0; j < neighbors.length; j++) {
        if (i === j) continue;

        const [fromId, fromEdge] = neighbors[i];
        const [toId, toEdge] = neighbors[j];

        const fromRank = this.nodeRank.get(fromId) || Infinity;
        const toRank = this.nodeRank.get(toId) || Infinity;

        if (fromRank < rank || toRank < rank) continue;

        const shortcutTime = fromEdge.currentTime + toEdge.currentTime;
        const shortcutDistance = fromEdge.distance + toEdge.distance;

        const existingPath = this.findDirectPath(fromId, toId, nodeId);

        if (!existingPath || existingPath > shortcutTime) {
          const shortcut: CHShortcut = {
            from: fromId,
            to: toId,
            via: nodeId,
            distance: shortcutDistance,
            time: shortcutTime,
          };

          if (!this.shortcuts.has(fromId)) {
            this.shortcuts.set(fromId, []);
          }
          this.shortcuts.get(fromId)!.push(shortcut);
        }
      }
    }
  }

  chQuery(startId: string, goalId: string): PathResult | null {
    if (this.shortcuts.size === 0) {
      return this.aStarSearch(startId, goalId);
    }

    const forwardDist = new Map<string, number>();
    const backwardDist = new Map<string, number>();
    const forwardPrev = new Map<string, string>();
    const backwardPrev = new Map<string, string>();

    const forwardQueue = new MinHeap();
    const backwardQueue = new MinHeap();

    forwardDist.set(startId, 0);
    backwardDist.set(goalId, 0);

    forwardQueue.push({ nodeId: startId, priority: 0 });
    backwardQueue.push({ nodeId: goalId, priority: 0 });

    let bestPath: { meeting: string; distance: number } | null = null;
    let nodesExplored = 0;

    while (!forwardQueue.isEmpty() || !backwardQueue.isEmpty()) {
      if (!forwardQueue.isEmpty()) {
        const current = forwardQueue.pop()!;
        nodesExplored++;

        if (backwardDist.has(current.nodeId)) {
          const totalDist =
            forwardDist.get(current.nodeId)! +
            backwardDist.get(current.nodeId)!;
          if (!bestPath || totalDist < bestPath.distance) {
            bestPath = { meeting: current.nodeId, distance: totalDist };
          }
        }

        this.relaxForward(
          current.nodeId,
          forwardDist,
          forwardPrev,
          forwardQueue
        );
      }

      if (!backwardQueue.isEmpty()) {
        const current = backwardQueue.pop()!;
        nodesExplored++;

        if (forwardDist.has(current.nodeId)) {
          const totalDist =
            forwardDist.get(current.nodeId)! +
            backwardDist.get(current.nodeId)!;
          if (!bestPath || totalDist < bestPath.distance) {
            bestPath = { meeting: current.nodeId, distance: totalDist };
          }
        }

        this.relaxBackward(
          current.nodeId,
          backwardDist,
          backwardPrev,
          backwardQueue
        );
      }

      if (bestPath && forwardQueue.isEmpty() && backwardQueue.isEmpty()) break;
    }

    if (!bestPath) return null;

    const path = this.reconstructCHPath(
      startId,
      goalId,
      bestPath.meeting,
      forwardPrev,
      backwardPrev
    );

    return {
      path,
      distance: bestPath.distance,
      time: bestPath.distance,
      nodesExplored,
    };
  }

  private relaxForward(
    nodeId: string,
    dist: Map<string, number>,
    prev: Map<string, string>,
    queue: MinHeap
  ): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;

    const currentDist = dist.get(nodeId) || Infinity;
    const currentRank = this.nodeRank.get(nodeId) || 0;

    for (const [neighborId, edge] of node.edges) {
      const neighborRank = this.nodeRank.get(neighborId) || 0;
      if (neighborRank < currentRank) continue;

      const newDist = currentDist + edge.currentTime;
      if (newDist < (dist.get(neighborId) || Infinity)) {
        dist.set(neighborId, newDist);
        prev.set(neighborId, nodeId);
        queue.push({ nodeId: neighborId, priority: newDist });
      }
    }

    const shortcuts = this.shortcuts.get(nodeId) || [];
    for (const shortcut of shortcuts) {
      const neighborRank = this.nodeRank.get(shortcut.to) || 0;
      if (neighborRank < currentRank) continue;

      const newDist = currentDist + shortcut.time;
      if (newDist < (dist.get(shortcut.to) || Infinity)) {
        dist.set(shortcut.to, newDist);
        prev.set(shortcut.to, nodeId);
        queue.push({ nodeId: shortcut.to, priority: newDist });
      }
    }
  }

  private relaxBackward(
    nodeId: string,
    dist: Map<string, number>,
    prev: Map<string, string>,
    queue: MinHeap
  ): void {
    const currentDist = dist.get(nodeId) || Infinity;
    const currentRank = this.nodeRank.get(nodeId) || 0;

    for (const [sourceId, node] of this.nodes) {
      if (!node.edges.has(nodeId)) continue;

      const sourceRank = this.nodeRank.get(sourceId) || 0;
      if (sourceRank < currentRank) continue;

      const edge = node.edges.get(nodeId)!;
      const newDist = currentDist + edge.currentTime;

      if (newDist < (dist.get(sourceId) || Infinity)) {
        dist.set(sourceId, newDist);
        prev.set(sourceId, nodeId);
        queue.push({ nodeId: sourceId, priority: newDist });
      }
    }
  }

  private reconstructCHPath(
    start: string,
    goal: string,
    meeting: string,
    forwardPrev: Map<string, string>,
    backwardPrev: Map<string, string>
  ): string[] {
    const forwardPath: string[] = [];
    let current = meeting;

    while (current !== start) {
      forwardPath.unshift(current);
      current = forwardPrev.get(current) || start;
    }
    forwardPath.unshift(start);

    const backwardPath: string[] = [];
    current = meeting;

    while (current !== goal) {
      const next = backwardPrev.get(current);
      if (!next) break;
      backwardPath.push(next);
      current = next;
    }

    return [...forwardPath, ...backwardPath];
  }

  updateTraffic(
    edgeUpdates: Array<{ from: string; to: string; multiplier: number }>
  ): void {
    for (const update of edgeUpdates) {
      const node = this.nodes.get(update.from);
      if (!node) continue;

      const edge = node.edges.get(update.to);
      if (edge) {
        edge.trafficMultiplier = update.multiplier;
        edge.currentTime = edge.baseTime * update.multiplier;
      }
    }
  }

  getETA(from: Coordinate, to: Coordinate): number | null {
    const startNode = this.findNearestNode(from);
    const goalNode = this.findNearestNode(to);

    if (!startNode || !goalNode) {
      return this.estimateETAHaversine(from, to);
    }

    const result = this.chQuery(startNode.id, goalNode.id);
    return result ? result.time : this.estimateETAHaversine(from, to);
  }

  private estimateETAHaversine(from: Coordinate, to: Coordinate): number {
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

  getStats(): { nodes: number; shortcuts: number; indexed: number } {
    return {
      nodes: this.nodes.size,
      shortcuts: this.shortcuts.size,
      indexed: this.nodeIndex.size,
    };
  }
}

export const networkGraph = new NetworkGraph();
