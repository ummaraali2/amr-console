import {
  AISLE_COUNT,
  AISLE_SPACING_M,
  CELL_LENGTH_M,
  CROSS_AISLE_COUNT,
  CROSS_AISLE_SPACING_M,
} from './constants';

/** Segment kinds. */
export const SEGMENT_AISLE = 0;
export const SEGMENT_LANE = 1;

/** Marks "no cell", "no segment", "no robot" in the integer tables below. */
export const NONE = -1;

/** Travel lanes per cross-aisle: one each way. */
export const LANES_PER_CROSS_AISLE = 2;

/** Most moves out of one segment: two at its end node, or up to three through a link. */
export const MAX_TRANSITIONS = 3;

/** Longest single step a robot reserves: two nodes and the cell beyond. */
export const MAX_STEP_CELLS = 3;

/**
 * Extra route cost, metres, per robot already in a candidate segment. A
 * robot at an intersection takes a detour once the direct way holds about a
 * detour's length worth of robots, which spreads load across the grid
 * instead of funnelling every route through the same nodes.
 */
export const CONGESTION_COST_M = 3;

/**
 * The traffic network of the fulfilment floor.
 *
 * AISLE_COUNT pick aisles run along z. They are narrow and one-way,
 * alternating direction (even aisles +z, odd −z). CROSS_AISLE_COUNT
 * cross-aisles run along x. They are the main travel routes, so each has two
 * one-way lanes, CELL_LENGTH_M apart: the lower lane runs −x, the upper +x.
 * Every node can reach every other node.
 *
 * Nodes sit where an aisle crosses a lane. A directed segment joins two
 * neighbouring nodes along an aisle or a lane, and is divided into interior
 * cells of CELL_LENGTH_M. The aisle link between the two lanes of one
 * cross-aisle is exactly one cell long, so it has no interior cells: node
 * leads straight to node. A cell, node or interior, holds at most one robot.
 * Neighbouring cell centres are always exactly CELL_LENGTH_M apart.
 *
 * Routing is by segment, not node, so it knows which way a robot arrives
 * and can forbid a lane from U-turning into its opposite lane (see the
 * transition tables).
 *
 * Everything is a flat typed array indexed by node, segment or cell id.
 * Topology is built once and never changes. `cellOwner` and `segmentLoad`
 * are the mutable tables: which robot holds each cell, and how many
 * interior cells of each segment are held.
 *
 * Ids: lane line l = 2 × crossAisle + (0 lower | 1 upper); node id =
 * l × AISLE_COUNT + aisle. Cells 0..nodeCount−1 are the node cells (cell id
 * = node id); segment interior cells follow, contiguous per segment in
 * travel order.
 */
export class WarehouseGraph {
  readonly laneCount = CROSS_AISLE_COUNT * LANES_PER_CROSS_AISLE;
  readonly nodeCount = AISLE_COUNT * this.laneCount;
  readonly nodeX: Float64Array;
  readonly nodeZ: Float64Array;
  /** Outgoing segments per node, two entries per node, NONE where absent. */
  readonly nodeOut: Int32Array;

  readonly segmentCount: number;
  readonly segFrom: Int32Array;
  readonly segTo: Int32Array;
  readonly segKind: Int8Array;
  /** Aisle index for aisle segments, lane line index for lane segments. */
  readonly segLine: Int8Array;
  readonly segDirX: Int8Array;
  readonly segDirZ: Int8Array;
  readonly segLength: Float64Array;
  readonly segFirstCell: Int32Array;
  readonly segCellCount: Int32Array;

  readonly cellCount: number;
  readonly cellX: Float64Array;
  readonly cellZ: Float64Array;
  /** Segment of an interior cell, NONE for node cells. */
  readonly cellSegment: Int32Array;
  /** Aisle interior cells: where robots pick and drop. */
  readonly pickCells: Int32Array;
  /** Every interior cell, aisle and lane: where robots may start. */
  readonly laneCells: Int32Array;

  /**
   * Allowed moves out of each segment, MAX_TRANSITIONS per segment, NONE
   * where absent: the next segment with interior cells, entered straight
   * from this segment's end node or through one zero-length link.
   */
  readonly transitionTo: Int32Array;
  /** The second node passed when a transition goes through a link, else NONE. */
  readonly transitionVia: Int32Array;
  /**
   * Shortest route length in metres from the start of segment x to the start
   * of segment y, honouring turn rules: `[x * segmentCount + y]`.
   */
  readonly routeDistance: Float64Array;

  /** Robot holding each cell, or NONE. */
  readonly cellOwner: Int32Array;
  /** Interior cells held per segment. */
  readonly segmentLoad: Int32Array;

  constructor() {
    const n = this.nodeCount;
    const lanes = this.laneCount;
    this.nodeX = new Float64Array(n);
    this.nodeZ = new Float64Array(n);
    for (let l = 0; l < lanes; l++) {
      const crossZ = ((l >> 1) - (CROSS_AISLE_COUNT - 1) / 2) * CROSS_AISLE_SPACING_M;
      const z = crossZ + ((l & 1) === 0 ? -CELL_LENGTH_M / 2 : CELL_LENGTH_M / 2);
      for (let a = 0; a < AISLE_COUNT; a++) {
        this.nodeX[l * AISLE_COUNT + a] = (a - (AISLE_COUNT - 1) / 2) * AISLE_SPACING_M;
        this.nodeZ[l * AISLE_COUNT + a] = z;
      }
    }

    const segCount = AISLE_COUNT * (lanes - 1) + lanes * (AISLE_COUNT - 1);
    this.segmentCount = segCount;
    this.segFrom = new Int32Array(segCount);
    this.segTo = new Int32Array(segCount);
    this.segKind = new Int8Array(segCount);
    this.segLine = new Int8Array(segCount);
    this.segDirX = new Int8Array(segCount);
    this.segDirZ = new Int8Array(segCount);
    this.segLength = new Float64Array(segCount);
    this.segFirstCell = new Int32Array(segCount);
    this.segCellCount = new Int32Array(segCount);

    let s = 0;
    let nextCell = n;
    const addSegment = (from: number, to: number, kind: number, line: number): void => {
      const dx = this.nodeX[to] - this.nodeX[from];
      const dz = this.nodeZ[to] - this.nodeZ[from];
      const length = Math.abs(dx) + Math.abs(dz);
      const interior = Math.round(length / CELL_LENGTH_M) - 1;
      this.segFrom[s] = from;
      this.segTo[s] = to;
      this.segKind[s] = kind;
      this.segLine[s] = line;
      this.segDirX[s] = Math.sign(dx);
      this.segDirZ[s] = Math.sign(dz);
      this.segLength[s] = length;
      this.segFirstCell[s] = nextCell;
      this.segCellCount[s] = interior;
      nextCell += interior;
      s++;
    };
    for (let a = 0; a < AISLE_COUNT; a++) {
      const up = a % 2 === 0;
      for (let l = 0; l < lanes - 1; l++) {
        const lo = l * AISLE_COUNT + a;
        const hi = (l + 1) * AISLE_COUNT + a;
        addSegment(up ? lo : hi, up ? hi : lo, SEGMENT_AISLE, a);
      }
    }
    for (let l = 0; l < lanes; l++) {
      const east = (l & 1) === 1;
      for (let a = 0; a < AISLE_COUNT - 1; a++) {
        const west = l * AISLE_COUNT + a;
        const eastNode = west + 1;
        addSegment(east ? west : eastNode, east ? eastNode : west, SEGMENT_LANE, l);
      }
    }

    this.cellCount = nextCell;
    this.cellX = new Float64Array(nextCell);
    this.cellZ = new Float64Array(nextCell);
    this.cellSegment = new Int32Array(nextCell).fill(NONE);
    this.cellOwner = new Int32Array(nextCell).fill(NONE);
    this.segmentLoad = new Int32Array(segCount);
    this.cellX.set(this.nodeX);
    this.cellZ.set(this.nodeZ);
    let pickCount = 0;
    for (let seg = 0; seg < segCount; seg++) {
      const from = this.segFrom[seg];
      for (let k = 0; k < this.segCellCount[seg]; k++) {
        const cell = this.segFirstCell[seg] + k;
        this.cellX[cell] = this.nodeX[from] + this.segDirX[seg] * (k + 1) * CELL_LENGTH_M;
        this.cellZ[cell] = this.nodeZ[from] + this.segDirZ[seg] * (k + 1) * CELL_LENGTH_M;
        this.cellSegment[cell] = seg;
      }
      if (this.segKind[seg] === SEGMENT_AISLE) pickCount += this.segCellCount[seg];
    }
    this.laneCells = new Int32Array(nextCell - n);
    for (let k = 0; k < nextCell - n; k++) this.laneCells[k] = n + k;
    this.pickCells = new Int32Array(pickCount);
    let p = 0;
    for (let cell = n; cell < nextCell; cell++) {
      if (this.segKind[this.cellSegment[cell]] === SEGMENT_AISLE) this.pickCells[p++] = cell;
    }

    this.nodeOut = new Int32Array(n * 2).fill(NONE);
    for (let seg = 0; seg < segCount; seg++) {
      const from = this.segFrom[seg];
      this.nodeOut[from * 2 + (this.nodeOut[from * 2] === NONE ? 0 : 1)] = seg;
    }

    // Moves between segments. A lane may not U-turn into the opposite lane
    // of its own cross-aisle through the link between them: two short,
    // opposing lanes feeding each other is a two-segment cycle that
    // gridlocks under load. The one exception is a lane end where the U-turn
    // is the only way on; that turn runs one way only, so it cannot close a
    // cycle.
    this.transitionTo = new Int32Array(segCount * MAX_TRANSITIONS).fill(NONE);
    this.transitionVia = new Int32Array(segCount * MAX_TRANSITIONS).fill(NONE);
    for (let seg = 0; seg < segCount; seg++) {
      if (this.segCellCount[seg] === 0) continue;
      let count = 0;
      let uTurn = NONE;
      let uTurnVia = NONE;
      const end = this.segTo[seg];
      for (let k = 0; k < 2; k++) {
        const out = this.nodeOut[end * 2 + k];
        if (out === NONE) continue;
        if (this.segCellCount[out] > 0) {
          this.transitionTo[seg * MAX_TRANSITIONS + count] = out;
          count++;
          continue;
        }
        const via = this.segTo[out];
        for (let j = 0; j < 2; j++) {
          const next = this.nodeOut[via * 2 + j];
          if (next === NONE) continue;
          if (this.segKind[seg] === SEGMENT_LANE && this.segKind[next] === SEGMENT_LANE) {
            uTurn = next;
            uTurnVia = via;
            continue;
          }
          this.transitionTo[seg * MAX_TRANSITIONS + count] = next;
          this.transitionVia[seg * MAX_TRANSITIONS + count] = via;
          count++;
        }
      }
      if (count === 0 && uTurn !== NONE) {
        this.transitionTo[seg * MAX_TRANSITIONS] = uTurn;
        this.transitionVia[seg * MAX_TRANSITIONS] = uTurnVia;
      }
    }

    // All-pairs shortest routes between segments (Floyd–Warshall over 112).
    const S = segCount;
    this.routeDistance = new Float64Array(S * S).fill(Infinity);
    for (let x = 0; x < S; x++) {
      this.routeDistance[x * S + x] = 0;
      for (let k = 0; k < MAX_TRANSITIONS; k++) {
        const y = this.transitionTo[x * MAX_TRANSITIONS + k];
        if (y === NONE) continue;
        const link = this.transitionVia[x * MAX_TRANSITIONS + k] === NONE ? 0 : CELL_LENGTH_M;
        this.routeDistance[x * S + y] = Math.min(this.routeDistance[x * S + y], this.segLength[x] + link);
      }
    }
    for (let k = 0; k < S; k++) {
      for (let u = 0; u < S; u++) {
        const uk = this.routeDistance[u * S + k];
        if (uk === Infinity) continue;
        for (let v = 0; v < S; v++) {
          const via = uk + this.routeDistance[k * S + v];
          if (via < this.routeDistance[u * S + v]) this.routeDistance[u * S + v] = via;
        }
      }
    }
  }

  /** True when `cell` is an intersection. */
  isNode(cell: number): boolean {
    return cell < this.nodeCount;
  }

  /**
   * The next step from interior cell `cell` toward interior cell `target`,
   * written into `out`; returns how many cells it spans.
   *
   * Inside a segment the step is the next cell: one-way traffic never
   * reverses. From a segment's last cell the step is the run of
   * intersection nodes ahead together with the first cell beyond them,
   * because a robot may enter an intersection only if it can also leave it.
   * Each allowed move is costed as the onward route length plus
   * CONGESTION_COST_M per robot already in the segment it enters; the
   * cheapest wins, ties to the first listed. Allocates nothing.
   */
  nextStep(cell: number, target: number, out: Int32Array): number {
    const seg = this.cellSegment[cell];
    if (cell < this.segFirstCell[seg] + this.segCellCount[seg] - 1) {
      out[0] = cell + 1;
      return 1;
    }
    const goal = this.cellSegment[target];
    const S = this.segmentCount;
    let best = NONE;
    let bestCost = Infinity;
    for (let k = 0; k < MAX_TRANSITIONS; k++) {
      const next = this.transitionTo[seg * MAX_TRANSITIONS + k];
      if (next === NONE) continue;
      const link = this.transitionVia[seg * MAX_TRANSITIONS + k] === NONE ? 0 : CELL_LENGTH_M;
      const cost = link + this.routeDistance[next * S + goal] + CONGESTION_COST_M * this.segmentLoad[next];
      if (cost < bestCost) {
        bestCost = cost;
        best = k;
      }
    }
    const next = this.transitionTo[seg * MAX_TRANSITIONS + best];
    const via = this.transitionVia[seg * MAX_TRANSITIONS + best];
    out[0] = this.segTo[seg];
    if (via === NONE) {
      out[1] = this.segFirstCell[next];
      return 2;
    }
    out[1] = via;
    out[2] = this.segFirstCell[next];
    return 3;
  }

  /** Claims `cell` for `robot`. Fails if another robot holds it. */
  reserve(cell: number, robot: number): boolean {
    const owner = this.cellOwner[cell];
    if (owner === robot) return true;
    if (owner !== NONE) return false;
    this.cellOwner[cell] = robot;
    if (cell >= this.nodeCount) this.segmentLoad[this.cellSegment[cell]]++;
    return true;
  }

  /** Releases `cell` if `robot` holds it. */
  release(cell: number, robot: number): void {
    if (this.cellOwner[cell] !== robot) return;
    this.cellOwner[cell] = NONE;
    if (cell >= this.nodeCount) this.segmentLoad[this.cellSegment[cell]]--;
  }
}
