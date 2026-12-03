import {
  CELL_LENGTH_M,
  MAX_ACCEL_MPS2,
  ROBOT_LENGTH_M,
  MAX_SLOTS,
  MAX_SPEED_MPS,
  MAX_YAW_RATE_RADPS,
  PATH_ID_NONE,
  SIM_TICK_HZ,
  SIM_TICKS_PER_PUBLISH,
} from './constants';
import { wrapAngle } from './interpolator';
import {
  S_BATTERY,
  S_MOTOR_AMPS,
  S_PATH_ID,
  S_SERIAL,
  S_SRC_TIME,
  S_STATE_CODE,
  S_VX,
  S_VZ,
  S_WALL_TIME,
  S_X,
  S_YAW,
  S_Z,
  type RosterEntry,
  type SampleRingWriter,
} from './simProtocol';
import { RobotStateCode, type OperatorCommand, type RobotMetadata } from './types';
import { MAX_STEP_CELLS, NONE, WarehouseGraph } from './warehouseGraph';

/**
 * The fleet clock's reading at simulation frame 0, ms. A fixed Unix-epoch-
 * scale value, like a real fleet manager's clock and unlike the browser's,
 * so clock sync has a real offset to find. Fixed, not Date.now(), so runs
 * are reproducible.
 */
export const FLEET_CLOCK_EPOCH_MS = 1_796_000_000_000;

/** Simulated fleet-manager acknowledgement delay, in ticks (150 ms). */
export const SIM_ACK_DELAY_TICKS = 9;

/** Robots the simulation can hold at once. */
export const SIM_ROBOT_CAPACITY = MAX_SLOTS;

/**
 * Reserved cells per robot, in travel order: the cell it is leaving, the
 * one it is entering, and at most one further step. A step is one interior
 * cell, or a run of intersection nodes (at most two: both lanes of a
 * cross-aisle) together with the cell beyond them.
 */
const CHAIN = 5;
/** Most intersection nodes one step crosses. */
const MAX_CLAIMS = MAX_STEP_CELLS - 1;

const DT = 1 / SIM_TICK_HZ;
const HOP = CELL_LENGTH_M;
/**
 * Progress along a hop at which the chassis has fully left the cell it came
 * from: its rear (half a length behind centre) crosses the cell boundary
 * (half a cell ahead of the old centre). The cell is released here, not at
 * the next centre, so the robot behind can follow as closely as is safe.
 */
const TAIL_CLEAR_M = HOP - (CELL_LENGTH_M - ROBOT_LENGTH_M) / 2;
const DWELL_MIN_TICKS = 60;
const DWELL_SPREAD_TICKS = 120;
/** Battery drain, fraction per second: idle, plus extra at full speed. */
const DRAIN_IDLE_PER_S = 0.002 / 60;
const DRAIN_MOVING_PER_S = 0.008 / 60;

/** Simulated time of a frame, ms. Always computed from the integer frame, never accumulated. */
export function frameToMs(frame: number): number {
  return (frame * 1000) / SIM_TICK_HZ;
}

/** Mulberry32. Small, fast, and identical on every platform. */
export class Prng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** Uniform in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Uniform integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

/** Traffic health counters, for the fleet test and for diagnosing a run. */
export interface TrafficStats {
  /** Ticks in which at least one circular wait existed. Any non-zero value is a deadlock. */
  deadlockTicks: number;
  /** Longest continuous wait by one robot for a blocked cell, ticks. */
  maxWaitTicks: number;
  /** Times a robot reached its target. */
  tasksCompleted: number;
  /** Total distance driven by all robots, metres. */
  distanceM: number;
}

export interface SimCoreOptions {
  readonly seed: number;
  readonly fleetSize: number;
  /** Where samples are published. */
  readonly writer: SampleRingWriter;
  /** Shared wall clock for transit-delay measurement, ms. */
  readonly wallClockMs: () => number;
}

/**
 * The deterministic fleet simulation.
 *
 * Advances only through `step()`, one fixed 1/SIM_TICK_HZ tick at a time,
 * counting integer frames. It knows nothing about real time: the worker
 * decides how many steps are due, a test steps it directly. Same seed and
 * same calls, same result, bit for bit.
 *
 * Traffic rules, which make the floor collision-free by construction:
 * - A robot moves only into cells it has reserved. A cell has one owner.
 *   It releases a cell the moment its chassis has cleared it.
 * - It enters an intersection only if it has also reserved the cell beyond
 *   it, so no robot ever stops inside an intersection and blocks cross
 *   traffic.
 * - It reserves the next cell only once it is within braking distance of
 *   the current one, and brakes to a stop at a cell centre if it cannot.
 * - The order robots are processed rotates every tick, so no robot wins
 *   every contested cell by index alone.
 * - At an intersection the exit is chosen by distance plus congestion
 *   (WarehouseGraph.nextCellToward), so load spreads across the grid.
 *
 * Robots are omnidirectional: position follows the cell path, and the
 * chassis turns toward the travel direction at a limited rate while moving.
 */
export class SimCore {
  readonly graph = new WarehouseGraph();
  /** Ticks simulated so far. */
  frame = 0;
  readonly traffic: TrafficStats = { deadlockTicks: 0, maxWaitTicks: 0, tasksCompleted: 0, distanceM: 0 };

  // Per-robot state, indexed by sim index (0..SIM_ROBOT_CAPACITY−1).
  readonly active = new Uint8Array(SIM_ROBOT_CAPACITY);
  readonly serial = new Int32Array(SIM_ROBOT_CAPACITY).fill(NONE);
  readonly x = new Float64Array(SIM_ROBOT_CAPACITY);
  readonly z = new Float64Array(SIM_ROBOT_CAPACITY);
  readonly yaw = new Float64Array(SIM_ROBOT_CAPACITY);
  readonly vx = new Float64Array(SIM_ROBOT_CAPACITY);
  readonly vz = new Float64Array(SIM_ROBOT_CAPACITY);
  private readonly speed = new Float64Array(SIM_ROBOT_CAPACITY);
  private readonly progress = new Float64Array(SIM_ROBOT_CAPACITY);
  private readonly chain = new Int32Array(SIM_ROBOT_CAPACITY * CHAIN).fill(NONE);
  private readonly chainLen = new Int32Array(SIM_ROBOT_CAPACITY);
  private readonly target = new Int32Array(SIM_ROBOT_CAPACITY).fill(NONE);
  private readonly dwell = new Int32Array(SIM_ROBOT_CAPACITY);
  private readonly waitTicks = new Int32Array(SIM_ROBOT_CAPACITY);
  private readonly waitFor = new Int32Array(SIM_ROBOT_CAPACITY).fill(NONE);
  private readonly visit = new Int32Array(SIM_ROBOT_CAPACITY);
  private readonly battery = new Float64Array(SIM_ROBOT_CAPACITY);
  private readonly motorAmps = new Float64Array(SIM_ROBOT_CAPACITY);
  private readonly stateCode = new Uint8Array(SIM_ROBOT_CAPACITY);
  private readonly pathId = new Int32Array(SIM_ROBOT_CAPACITY).fill(PATH_ID_NONE);

  /** Scratch for `extend`. */
  private readonly stepCells = new Int32Array(MAX_STEP_CELLS);
  /** Robot claiming each intersection node, or NONE. */
  private readonly nodeClaim: Int32Array;
  /** Nodes each robot claims, MAX_CLAIMS per robot. */
  private readonly claimedNodes = new Int32Array(SIM_ROBOT_CAPACITY * MAX_CLAIMS).fill(NONE);
  private readonly rng: Prng;
  private readonly writer: SampleRingWriter;
  private readonly wallClockMs: () => number;
  private nextSerial = 0;
  private nextPathId = 0;
  private visitStamp = 0;
  private pendingJoins: RosterEntry[] = [];
  private pendingAcks: { commandId: string; dueFrame: number }[] = [];

  constructor(options: SimCoreOptions) {
    this.nodeClaim = new Int32Array(this.graph.nodeCount).fill(NONE);
    this.rng = new Prng(options.seed);
    this.writer = options.writer;
    this.wallClockMs = options.wallClockMs;
    if (options.fleetSize > SIM_ROBOT_CAPACITY) {
      throw new Error(`SimCore: fleet of ${options.fleetSize} exceeds capacity ${SIM_ROBOT_CAPACITY}`);
    }
    for (let i = 0; i < options.fleetSize; i++) this.addRobot();
  }

  /** Robots currently on the floor. */
  get robotCount(): number {
    let n = 0;
    for (let i = 0; i < SIM_ROBOT_CAPACITY; i++) n += this.active[i];
    return n;
  }

  /**
   * Places a new robot on a free aisle cell and announces it in the next
   * roster. Returns its roster entry, or undefined when the floor is full.
   */
  addRobot(): RosterEntry | undefined {
    const i = this.active.indexOf(0);
    if (i === NONE) return undefined;
    const g = this.graph;
    const lanes = g.laneCells;
    const start = this.rng.int(lanes.length);
    let cell = NONE;
    for (let k = 0; k < lanes.length; k++) {
      const c = lanes[(start + k) % lanes.length];
      if (g.cellOwner[c] === NONE) {
        cell = c;
        break;
      }
    }
    if (cell === NONE) return undefined;

    const serial = this.nextSerial++;
    g.reserve(cell, i);
    this.active[i] = 1;
    this.serial[i] = serial;
    this.chain[i * CHAIN] = cell;
    this.chainLen[i] = 1;
    this.progress[i] = 0;
    this.speed[i] = 0;
    const seg = g.cellSegment[cell];
    this.yaw[i] = Math.atan2(-g.segDirZ[seg], g.segDirX[seg]);
    this.x[i] = g.cellX[cell];
    this.z[i] = g.cellZ[cell];
    this.vx[i] = 0;
    this.vz[i] = 0;
    this.battery[i] = 0.55 + 0.45 * this.rng.next();
    this.motorAmps[i] = 0.8;
    this.stateCode[i] = RobotStateCode.NOMINAL;
    this.waitTicks[i] = 0;
    this.dwell[i] = 0;
    this.assignTask(i);

    const entry: RosterEntry = Object.freeze({ serial, metadata: robotMetadata(serial) });
    this.pendingJoins.push(entry);
    return entry;
  }

  /** Takes a robot off the floor. It frees its cells and stops publishing. */
  removeRobot(serial: number): boolean {
    const i = this.serial.indexOf(serial);
    if (i === NONE || this.active[i] === 0) return false;
    for (let k = 0; k < this.chainLen[i]; k++) {
      this.graph.release(this.chain[i * CHAIN + k], i);
      this.chain[i * CHAIN + k] = NONE;
    }
    this.chainLen[i] = 0;
    this.active[i] = 0;
    this.serial[i] = NONE;
    this.target[i] = NONE;
    this.waitFor[i] = NONE;
    this.dropClaims(i);
    return true;
  }

  /** Queues a command. The simulated fleet manager accepts it after SIM_ACK_DELAY_TICKS. */
  submitCommand(command: OperatorCommand): void {
    this.pendingAcks.push({ commandId: command.commandId, dueFrame: this.frame + SIM_ACK_DELAY_TICKS });
  }

  /** Roster entries added since the last call. */
  takeJoins(): RosterEntry[] {
    const joins = this.pendingJoins;
    this.pendingJoins = [];
    return joins;
  }

  /** Command ids whose acknowledgement is due, in submission order. */
  takeDueAcks(): string[] {
    const due: string[] = [];
    while (this.pendingAcks.length > 0 && (this.pendingAcks[0] as { dueFrame: number }).dueFrame <= this.frame) {
      due.push((this.pendingAcks.shift() as { commandId: string }).commandId);
    }
    return due;
  }

  /**
   * Advances one tick. Returns the number of samples published.
   * Allocates nothing.
   */
  step(): number {
    const cap = SIM_ROBOT_CAPACITY;
    const start = this.frame % cap;
    for (let k = 0; k < cap; k++) {
      const i = (start + k) % cap;
      if (this.active[i] === 1) this.advance(i);
    }
    this.detectDeadlock();
    this.frame++;

    let published = 0;
    const srcTime = FLEET_CLOCK_EPOCH_MS + frameToMs(this.frame);
    let wall = NaN;
    for (let i = 0; i < cap; i++) {
      if (this.active[i] === 0) continue;
      const serial = this.serial[i];
      if ((this.frame + serial) % SIM_TICKS_PER_PUBLISH !== 0) continue;
      if (published === 0) wall = this.wallClockMs();
      this.publish(i, serial, srcTime, wall);
      published++;
    }
    return published;
  }

  private publish(i: number, serial: number, srcTime: number, wall: number): void {
    const o = this.writer.claim();
    const d = this.writer.data;
    d[o + S_SERIAL] = serial;
    d[o + S_SRC_TIME] = srcTime;
    d[o + S_WALL_TIME] = wall;
    d[o + S_X] = this.x[i];
    d[o + S_Z] = this.z[i];
    d[o + S_YAW] = this.yaw[i];
    d[o + S_VX] = this.vx[i];
    d[o + S_VZ] = this.vz[i];
    d[o + S_BATTERY] = this.battery[i];
    d[o + S_MOTOR_AMPS] = this.motorAmps[i];
    d[o + S_STATE_CODE] = this.stateCode[i];
    d[o + S_PATH_ID] = this.pathId[i];
    this.writer.commit();
  }

  private assignTask(i: number): void {
    const picks = this.graph.pickCells;
    const here = this.chain[i * CHAIN];
    let t = here;
    while (t === here) t = picks[this.rng.int(picks.length)];
    this.target[i] = t;
    this.pathId[i] = this.nextPathId++;
  }

  /** One tick of one robot. */
  private advance(i: number): void {
    const g = this.graph;
    const base = i * CHAIN;
    let len = this.chainLen[i];
    let v = this.speed[i];
    const v0 = v;

    if (this.dwell[i] > 0) {
      this.dwell[i] = this.dwell[i] - 1;
      if (this.dwell[i] === 0) this.assignTask(i);
      this.finishTick(i, 0, v0, 0, 0);
      return;
    }

    const cur = this.chain[base];
    if (len === 1 && cur === this.target[i]) {
      this.dwell[i] = DWELL_MIN_TICKS + this.rng.int(DWELL_SPREAD_TICKS);
      this.pathId[i] = PATH_ID_NONE;
      this.traffic.tasksCompleted++;
      this.finishTick(i, 0, v0, 0, 0);
      return;
    }

    // Extend the reservation chain when stopped, or within braking distance
    // of the last reserved cell centre.
    const remaining = len === 1 ? 0 : HOP - this.progress[i];
    const brake = (v * v) / (2 * MAX_ACCEL_MPS2) + v * DT + 0.01;
    if (len <= 2 && remaining <= brake) {
      const last = this.chain[base + len - 1];
      if (last !== this.target[i]) {
        len = this.extend(i, last, len);
      }
    }

    if (len === 1) {
      this.finishTick(i, 0, v0, 0, 0);
      this.waitTicks[i] = this.waitTicks[i] + 1;
      if (this.waitTicks[i] > this.traffic.maxWaitTicks) this.traffic.maxWaitTicks = this.waitTicks[i];
      return;
    }
    this.waitTicks[i] = 0;
    this.waitFor[i] = NONE;

    // Speed: full ahead with a cell to spare, otherwise brake to stop at the
    // last reserved centre.
    const rem = HOP - this.progress[i];
    const limit = len >= 3 ? MAX_SPEED_MPS : Math.min(MAX_SPEED_MPS, Math.sqrt(2 * MAX_ACCEL_MPS2 * rem));
    v = Math.min(limit, v + MAX_ACCEL_MPS2 * DT);
    let s = this.progress[i] + v * DT;
    this.traffic.distanceM += v * DT;

    if (s >= HOP) {
      // Arrived at chain[1]: release the cell left behind and shift.
      g.release(cur, i);
      for (let k = 0; k < CHAIN - 1; k++) this.chain[base + k] = this.chain[base + k + 1];
      this.chain[base + CHAIN - 1] = NONE;
      len--;
      if (len >= 2) {
        s -= HOP;
      } else {
        s = 0;
        v = 0;
      }
    }
    if (len >= 2 && s >= TAIL_CLEAR_M) g.release(this.chain[base], i);
    this.chainLen[i] = len;
    this.progress[i] = s;

    const from = this.chain[base];
    let dx = 0;
    let dz = 0;
    if (len >= 2) {
      const to = this.chain[base + 1];
      dx = (g.cellX[to] - g.cellX[from]) / HOP;
      dz = (g.cellZ[to] - g.cellZ[from]) / HOP;
    }
    this.x[i] = g.cellX[from] + dx * s;
    this.z[i] = g.cellZ[from] + dz * s;
    this.finishTick(i, v, v0, dx, dz);
  }

  /**
   * Reserves the next step of the route after `last`: one interior cell, or
   * the intersection nodes ahead together with the cell beyond them, so that
   * no robot ever stops inside an intersection. All or nothing. Returns the
   * new chain length. Allocates nothing.
   *
   * Intersections are claimed, four-way-stop style. Joining a busy lane
   * needs every node of the step free at once, and continuous through
   * traffic would otherwise never leave that window open. So a robot held
   * up only by nodes, with its exit cell free, claims those nodes; other
   * robots may not reserve a node claimed by a robot that outranks them,
   * and the longest waiter wins a contested claim. A claim is dropped the moment the claimant's exit is
   * taken. Nodes are only ever held by robots already passing through, so a
   * claim never waits on a waiting robot and cannot close a deadlock.
   */
  private extend(i: number, last: number, len: number): number {
    const g = this.graph;
    const step = this.stepCells;
    const count = g.nextStep(last, this.target[i], step);
    const exit = step[count - 1];
    const exitOwner = g.cellOwner[exit];
    let blocker = exitOwner !== NONE && exitOwner !== i ? exitOwner : NONE;
    for (let k = 0; k < count - 1 && blocker === NONE; k++) {
      const node = step[k];
      const owner = g.cellOwner[node];
      const claimant = this.nodeClaim[node];
      if (owner !== NONE && owner !== i) blocker = owner;
      else if (claimant !== NONE && claimant !== i && this.outranks(claimant, i)) blocker = claimant;
    }

    this.dropClaims(i);
    if (blocker !== NONE) {
      this.waitFor[i] = blocker;
      if (exitOwner === NONE || exitOwner === i) {
        // Held up by nodes only: claim every node not claimed by a robot
        // that outranks this one.
        for (let k = 0; k < count - 1; k++) {
          const node = step[k];
          const claimant = this.nodeClaim[node];
          if (claimant === NONE || claimant === i || this.outranks(i, claimant)) {
            this.nodeClaim[node] = i;
            this.claimedNodes[i * MAX_CLAIMS + k] = node;
          }
        }
      }
      return len;
    }

    const base = i * CHAIN;
    for (let k = 0; k < count; k++) {
      const cell = step[k];
      g.reserve(cell, i);
      if (k < count - 1) this.nodeClaim[cell] = NONE;
      this.chain[base + len + k] = cell;
    }
    return len + count;
  }

  /**
   * Intersection priority: longer wait first, then lower index. A strict
   * total order, so two claimants can never each hold a node the other
   * needs.
   */
  private outranks(a: number, b: number): boolean {
    const wa = this.waitTicks[a];
    const wb = this.waitTicks[b];
    return wa > wb || (wa === wb && a < b);
  }

  /** Releases every intersection claim robot `i` holds. */
  private dropClaims(i: number): void {
    for (let k = 0; k < MAX_CLAIMS; k++) {
      const node = this.claimedNodes[i * MAX_CLAIMS + k];
      if (node === NONE) continue;
      if (this.nodeClaim[node] === i) this.nodeClaim[node] = NONE;
      this.claimedNodes[i * MAX_CLAIMS + k] = NONE;
    }
  }

  /** Writes speed, velocity, heading, battery and motor current for the tick. */
  private finishTick(i: number, v: number, v0: number, dx: number, dz: number): void {
    this.speed[i] = v;
    this.vx[i] = dx * v;
    this.vz[i] = dz * v;
    if (v > 0) {
      const heading = Math.atan2(-dz, dx);
      const err = wrapAngle(heading - this.yaw[i]);
      const maxStep = MAX_YAW_RATE_RADPS * DT;
      const stepYaw = err > maxStep ? maxStep : err < -maxStep ? -maxStep : err;
      this.yaw[i] = wrapAngle(this.yaw[i] + stepYaw);
    }
    const load = v / MAX_SPEED_MPS;
    this.battery[i] = Math.max(0, this.battery[i] - DT * (DRAIN_IDLE_PER_S + DRAIN_MOVING_PER_S * load));
    const accel = Math.abs(v - v0) / DT / MAX_ACCEL_MPS2;
    this.motorAmps[i] = 0.8 + 3.2 * load + 2.0 * accel + 0.1 * (this.rng.next() - 0.5);
  }

  /**
   * Each waiting robot waits for exactly one other, so the wait-for graph is
   * a set of chains. A chain that closes on itself is a deadlock: nobody in
   * it can ever move. Allocates nothing.
   */
  private detectDeadlock(): void {
    let found = false;
    for (let i = 0; i < SIM_ROBOT_CAPACITY && !found; i++) {
      if (this.active[i] === 0 || this.waitTicks[i] === 0) continue;
      const stamp = ++this.visitStamp;
      let j = i;
      while (j !== NONE && this.active[j] === 1 && this.waitTicks[j] !== 0) {
        if (this.visit[j] === stamp) {
          found = true;
          break;
        }
        this.visit[j] = stamp;
        j = this.waitFor[j];
      }
    }
    if (found) this.traffic.deadlockTicks++;
  }
}

/** Durable facts for a simulated robot. Built once, at join. */
function robotMetadata(serial: number): RobotMetadata {
  const n = serial + 1;
  return Object.freeze({
    robotId: `AMR-${String(n).padStart(3, '0')}`,
    model: n % 3 === 0 ? 'OMNI-600' : 'OMNI-400',
    assignedBay: `MB-${(n % 4) + 1}`,
    firmwareVersion: n % 5 === 0 ? '4.2.0' : '4.2.1',
  });
}
