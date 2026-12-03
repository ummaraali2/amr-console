import { ClockSync } from './clockSync';
import {
  COMMAND_TIMEOUT_MS,
  FIELD_LAST_SEEN_MS,
  FIELD_SLOT_FLAGS,
  FIELD_SRC_TIME_MS,
  FLOATS_PER_SLOT,
  INCIDENT_FLEET_SIZE,
  INCIDENT_SEED,
  MAX_SLOTS,
  RENDER_DELAY_MS,
  SAMPLE_RING_CAPACITY,
  SLOT_FLAG_OCCUPIED,
  SLOT_FLAG_STALE,
  SOURCE_OWNED_FLAGS,
  STALE_THRESHOLD_MS,
} from './constants';
import type { EventLog } from './eventLog';
import { Interpolator } from './interpolator';
import {
  createSampleRing,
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
  SampleRingReader,
  type MainToWorker,
  type SampleRingBuffers,
  type SimLink,
  type WorkerToMain,
} from './simProtocol';
import { NO_SLOT, SlotRegistry } from './slotRegistry';
import type { SourceStats, TelemetrySource } from './TelemetrySource';
import {
  CommandRejectReason,
  CommandState,
  type CommandAck,
  type OperatorCommand,
  type RobotMetadata,
  type RobotStateCode,
} from './types';

/** Flag bits SimSource must preserve: everything it does not own. */
const CALLER_FLAGS = ~SOURCE_OWNED_FLAGS;
/** How often staleness and expiry are checked when no samples are arriving. */
const MAINTENANCE_INTERVAL_MS = 250;
/** Trailing window for message rate and mean delay: RATE_BUCKETS × RATE_BUCKET_MS. */
const RATE_BUCKETS = 10;
const RATE_BUCKET_MS = 100;

export interface SimSourceOptions {
  /** The console's event log. SimSource appends every discrete event to it. */
  readonly log: EventLog;
  readonly seed?: number;
  readonly fleetSize?: number;
  /** How to reach the simulation. Defaults to a Web Worker over a SharedArrayBuffer. */
  readonly link?: SimLink;
  /** Monotonic clock, ms, on the time origin of `readInto`'s `nowMs`. Defaults to performance.now(). */
  readonly now?: () => number;
  /** Clock shared with the simulation, ms, for transit-delay measurement. Defaults to timeOrigin + now(). */
  readonly wallNow?: () => number;
}

interface PendingCommand {
  readonly resolve: (ack: CommandAck) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * TelemetrySource backed by the deterministic fleet simulation.
 *
 * The simulation publishes each robot at SIM_PUBLISH_HZ (10 Hz), like a
 * real AMR, into a shared ring. This source drains the ring when the worker
 * says samples are ready, which is off the render path and keeps running
 * while a background tab renders nothing. Each sample is ordered by source
 * time, converted to the authoritative clock, and added to the
 * interpolator. `readInto` then only interpolates and flags.
 *
 * Discrete changes (joins, staleness, recovery, expiry, state changes,
 * connection, commands) go to the event log, from the drain and from a
 * 250 ms maintenance timer, never from `readInto`.
 */
export class SimSource implements TelemetrySource {
  private readonly log: EventLog;
  private readonly seed: number;
  private readonly fleetSize: number;
  private readonly link: SimLink;
  private readonly now: () => number;
  private readonly wallNow: () => number;

  private readonly registry = new SlotRegistry();
  private readonly clock = new ClockSync();
  private readonly interpolator = new Interpolator();
  private readonly slotBySerial = new Map<number, number>();
  private readonly serialBySlot = new Int32Array(MAX_SLOTS).fill(-1);
  /** Staleness as last logged, per slot. */
  private readonly loggedStale = new Uint8Array(MAX_SLOTS);
  /** State code of the newest accepted sample, per slot; −1 before the first. */
  private readonly lastState = new Int8Array(MAX_SLOTS).fill(-1);

  private readonly rateBucketId = new Float64Array(RATE_BUCKETS).fill(-1);
  private readonly rateCount = new Int32Array(RATE_BUCKETS);
  private readonly delaySum = new Float64Array(RATE_BUCKETS);

  private readonly stats: SourceStats = {
    connected: false,
    messagesPerSecond: 0,
    meanLatencyMs: 0,
    droppedMessages: 0,
    liveRobotCount: 0,
    staleRobotCount: 0,
  };
  private readonly pending = new Map<string, PendingCommand>();
  private reader: SampleRingReader | null = null;
  private epochMs = NaN;
  private running = false;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onMessage = (message: WorkerToMain): void => this.handle(message);

  constructor(options: SimSourceOptions) {
    this.log = options.log;
    this.seed = options.seed ?? INCIDENT_SEED;
    this.fleetSize = options.fleetSize ?? INCIDENT_FLEET_SIZE;
    this.link = options.link ?? new WorkerSimLink();
    this.now = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => performance.timeOrigin + performance.now());
  }

  start(): void {
    if (this.running) return;
    if (Number.isNaN(this.epochMs)) this.epochMs = this.now();
    this.clock.reset();
    // Running before open: a link may deliver the roster from inside open().
    this.running = true;
    this.setConnected(true);
    try {
      this.link.open(this.seed, this.fleetSize, this.onMessage);
    } catch (error) {
      this.running = false;
      this.setConnected(false);
      throw error;
    }
    this.reader = new SampleRingReader(this.link.ring);
    this.maintenanceTimer = setInterval(() => this.maintain(), MAINTENANCE_INTERVAL_MS);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.link.close();
    if (this.maintenanceTimer !== null) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    this.setConnected(false);
    for (const commandId of [...this.pending.keys()]) {
      this.settle(commandId, false, CommandRejectReason.DISCONNECTED, '');
    }
  }

  readInto(target: Float32Array, nowMs: number): void {
    const session = nowMs - this.epochMs;
    const renderMs = session - RENDER_DELAY_MS;
    const occupied = this.registry.occupied;
    const lastSeen = this.registry.lastSeenMs;
    const interp = this.interpolator;
    for (let slot = 0; slot < MAX_SLOTS; slot++) {
      const base = slot * FLOATS_PER_SLOT;
      const callerBits = target[base + FIELD_SLOT_FLAGS] & CALLER_FLAGS;
      if (occupied[slot] === 0 || !interp.hasPose(slot)) {
        target[base + FIELD_SLOT_FLAGS] = callerBits;
        continue;
      }
      interp.sampleInto(slot, renderMs, target, base);
      const seen = lastSeen[slot];
      target[base + FIELD_SRC_TIME_MS] = interp.newestTime(slot);
      target[base + FIELD_LAST_SEEN_MS] = seen;
      target[base + FIELD_SLOT_FLAGS] =
        session - seen > STALE_THRESHOLD_MS
          ? callerBits | SLOT_FLAG_OCCUPIED | SLOT_FLAG_STALE
          : callerBits | SLOT_FLAG_OCCUPIED;
    }
  }

  getStats(): Readonly<SourceStats> {
    return this.stats;
  }

  getRobotMetadata(slot: number): RobotMetadata | undefined {
    return this.registry.metadata(slot);
  }

  sendCommand(command: OperatorCommand): Promise<CommandAck> {
    const { commandId } = command;
    this.log.append({ type: 'COMMAND_SENT', atMs: this.session(), commandId, command: command.type });
    if (this.pending.has(commandId)) {
      return Promise.resolve(this.rejection(commandId, CommandRejectReason.REFUSED, 'duplicate command id in flight'));
    }
    if (!this.running) {
      return Promise.resolve(this.rejection(commandId, CommandRejectReason.DISCONNECTED, ''));
    }
    return new Promise<CommandAck>((resolve) => {
      const timer = setTimeout(
        () => this.settle(commandId, false, CommandRejectReason.TIMEOUT, ''),
        COMMAND_TIMEOUT_MS,
      );
      this.pending.set(commandId, { resolve, timer });
      this.link.send(command);
    });
  }

  /** Authoritative session time now, ms. */
  private session(): number {
    return this.now() - this.epochMs;
  }

  private handle(message: WorkerToMain): void {
    if (!this.running) return;
    switch (message.type) {
      case 'ROSTER':
        for (const entry of message.joined) this.join(entry.serial, entry.metadata);
        return;
      case 'SAMPLES':
        this.ingest();
        this.maintain();
        return;
      case 'ACK':
        this.settle(message.commandId, message.accepted, CommandRejectReason.REFUSED, message.detail);
        return;
      case 'FAULT':
        this.stop();
        return;
    }
  }

  private join(serial: number, metadata: RobotMetadata): void {
    const at = this.session();
    const rejoin = this.registry.slotOf(metadata.robotId);
    const slot = this.registry.acquire(metadata, at);
    if (slot === NO_SLOT) {
      this.log.append({ type: 'FLEET_CAPACITY_EXCEEDED', atMs: at, robotId: metadata.robotId });
      return;
    }
    const previousSerial = this.serialBySlot[slot];
    if (previousSerial !== -1) this.slotBySerial.delete(previousSerial);
    this.slotBySerial.set(serial, slot);
    this.serialBySlot[slot] = serial;
    // A rejoin (same robot ID, e.g. after a restart) keeps its slot and its
    // logged staleness, but its old samples belong to a previous session.
    this.interpolator.reset(slot);
    this.lastState[slot] = -1;
    if (rejoin === NO_SLOT) {
      this.loggedStale[slot] = 0;
      this.log.append({ type: 'ROBOT_JOINED', atMs: at, slot, robotId: metadata.robotId });
    }
  }

  /** Drains the sample ring. Allocates nothing unless it logs an event. */
  private ingest(): void {
    const reader = this.reader;
    if (reader === null) return;
    const arrival = this.session();
    const wall = this.wallNow();
    const bucketId = Math.floor(arrival / RATE_BUCKET_MS);
    const bucket = bucketId % RATE_BUCKETS;
    if (this.rateBucketId[bucket] !== bucketId) {
      this.rateBucketId[bucket] = bucketId;
      this.rateCount[bucket] = 0;
      this.delaySum[bucket] = 0;
    }
    const lostBefore = reader.lost;
    const d = reader.data;

    reader.begin();
    while (reader.next()) {
      const o = reader.offset;
      const serial = d[o + S_SERIAL] | 0;
      const src = d[o + S_SRC_TIME];
      const published = d[o + S_WALL_TIME];
      const x = d[o + S_X];
      const z = d[o + S_Z];
      const yaw = d[o + S_YAW];
      const vx = d[o + S_VX];
      const vz = d[o + S_VZ];
      const battery = d[o + S_BATTERY];
      const amps = d[o + S_MOTOR_AMPS];
      const state = d[o + S_STATE_CODE];
      const pathId = d[o + S_PATH_ID];
      if (!reader.valid()) {
        reader.lost++;
        continue;
      }
      const slot = this.slotBySerial.get(serial);
      if (slot === undefined) continue;

      this.clock.addOneWay(src, arrival);
      const accepted = this.interpolator.push(
        slot,
        this.clock.toAuthoritative(src),
        src,
        x,
        z,
        yaw,
        vx,
        vz,
        battery,
        amps,
        state,
        pathId,
      );
      if (!accepted) {
        this.stats.droppedMessages++;
        continue;
      }
      this.registry.touch(slot, arrival);
      this.rateCount[bucket] = this.rateCount[bucket] + 1;
      this.delaySum[bucket] = this.delaySum[bucket] + (wall - published);

      const previous = this.lastState[slot];
      if (previous !== -1 && previous !== state) {
        const meta = this.registry.metadata(slot);
        if (meta !== undefined) {
          this.log.append({
            type: 'STATE_CHANGED',
            atMs: arrival,
            slot,
            robotId: meta.robotId,
            from: previous as RobotStateCode,
            to: state as RobotStateCode,
          });
        }
      }
      this.lastState[slot] = state;
    }
    if (reader.lost > lostBefore) {
      this.log.append({ type: 'TELEMETRY_OVERRUN', atMs: arrival, lostSamples: reader.lost - lostBefore });
    }
  }

  /** Staleness, recovery and expiry events; health stats. */
  private maintain(): void {
    const at = this.session();
    const registry = this.registry;
    let live = 0;
    let stale = 0;
    for (let slot = 0; slot < MAX_SLOTS; slot++) {
      if (registry.occupied[slot] === 0) continue;
      const meta = registry.metadata(slot);
      if (meta === undefined) continue;
      if (registry.expired(slot, at)) {
        this.log.append({ type: 'ROBOT_LEFT', atMs: at, slot, robotId: meta.robotId });
        registry.release(slot);
        this.interpolator.reset(slot);
        this.slotBySerial.delete(this.serialBySlot[slot]);
        this.serialBySlot[slot] = -1;
        this.lastState[slot] = -1;
        this.loggedStale[slot] = 0;
        continue;
      }
      const isStale = at - registry.lastSeenMs[slot] > STALE_THRESHOLD_MS ? 1 : 0;
      if (isStale !== this.loggedStale[slot]) {
        this.loggedStale[slot] = isStale;
        this.log.append({
          type: isStale === 1 ? 'ROBOT_STALE' : 'ROBOT_RESTORED',
          atMs: at,
          slot,
          robotId: meta.robotId,
        });
      }
      if (isStale === 1) stale++;
      else live++;
    }

    // Completed buckets only: the current one is still filling and would
    // read low. The ring holds RATE_BUCKETS, so RATE_BUCKETS − 1 are complete.
    const currentBucket = Math.floor(at / RATE_BUCKET_MS);
    let messages = 0;
    let delay = 0;
    for (let b = 0; b < RATE_BUCKETS; b++) {
      const id = this.rateBucketId[b];
      if (id > currentBucket - RATE_BUCKETS && id < currentBucket) {
        messages += this.rateCount[b];
        delay += this.delaySum[b];
      }
    }
    this.stats.messagesPerSecond = (messages * 1000) / ((RATE_BUCKETS - 1) * RATE_BUCKET_MS);
    this.stats.meanLatencyMs = messages > 0 ? delay / messages : 0;
    this.stats.liveRobotCount = live;
    this.stats.staleRobotCount = stale;
  }

  private setConnected(connected: boolean): void {
    if (this.stats.connected === connected) return;
    this.stats.connected = connected;
    this.log.append({ type: 'CONNECTION_CHANGED', atMs: this.session(), connected });
  }

  private settle(commandId: string, accepted: boolean, reason: CommandRejectReason, detail: string): void {
    const pending = this.pending.get(commandId);
    if (pending === undefined) {
      if (accepted) this.log.append({ type: 'COMMAND_LATE_ACK', atMs: this.session(), commandId });
      return;
    }
    this.pending.delete(commandId);
    clearTimeout(pending.timer);
    if (accepted) {
      const atMs = this.session();
      this.log.append({ type: 'COMMAND_ACKNOWLEDGED', atMs, commandId });
      pending.resolve({ commandId, state: CommandState.ACKNOWLEDGED, atMs });
    } else {
      pending.resolve(this.rejection(commandId, reason, detail));
    }
  }

  private rejection(commandId: string, reason: CommandRejectReason, detail: string): CommandAck {
    const atMs = this.session();
    this.log.append({ type: 'COMMAND_REJECTED', atMs, commandId, reason, detail });
    return { commandId, state: CommandState.REJECTED, reason, atMs, detail };
  }
}

/**
 * The browser transport: the simulation in a dedicated worker, samples in a
 * SharedArrayBuffer. Refuses to start without cross-origin isolation rather
 * than run a worker that cannot share memory.
 */
class WorkerSimLink implements SimLink {
  private worker: Worker | null = null;
  private buffers: SampleRingBuffers | null = null;

  get ring(): SampleRingBuffers {
    if (this.buffers === null) throw new Error('WorkerSimLink: ring read before open()');
    return this.buffers;
  }

  open(seed: number, fleetSize: number, onMessage: (message: WorkerToMain) => void): void {
    if (typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) {
      throw new Error(
        'SimSource needs SharedArrayBuffer, which requires cross-origin isolation. Serve the console ' +
          'with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp ' +
          '(vite.config.ts sets them for dev and preview, vercel.json for production).',
      );
    }
    this.buffers = createSampleRing(SAMPLE_RING_CAPACITY, true);
    const worker = new Worker(new URL('./simWorker.ts', import.meta.url), { type: 'module', name: 'amr-sim' });
    worker.onmessage = (event: MessageEvent<WorkerToMain>) => onMessage(event.data);
    worker.onerror = (event: ErrorEvent) => onMessage({ type: 'FAULT', message: event.message });
    const init: MainToWorker = {
      type: 'INIT',
      seed,
      fleetSize,
      ringHeader: this.buffers.header,
      ringData: this.buffers.data,
    };
    worker.postMessage(init);
    this.worker = worker;
  }

  send(command: OperatorCommand): void {
    const message: MainToWorker = { type: 'COMMAND', command };
    this.worker?.postMessage(message);
  }

  close(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}
