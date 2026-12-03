import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIELD_BATTERY,
  FIELD_LAST_SEEN_MS,
  FIELD_MOTOR_AMPS,
  FIELD_PATH_ID,
  FIELD_SLOT_FLAGS,
  FIELD_STATE_CODE,
  FIELD_VX,
  FIELD_VZ,
  FIELD_X,
  FIELD_YAW,
  FIELD_Z,
  FLOATS_PER_SLOT,
  INCIDENT_FLEET_SIZE,
  INCIDENT_SEED,
  MAX_SLOTS,
  MAX_SPEED_MPS,
  SIM_TICK_HZ,
  SLOT_FLAG_OCCUPIED,
  SLOT_FLAG_SELECTED,
  SLOT_FLAG_STALE,
  SLOT_GRACE_PERIOD_MS,
  STALE_THRESHOLD_MS,
  TELEMETRY_BUFFER_LENGTH,
} from '../../src/engine/constants';
import { EventLog, type LogEvent } from '../../src/engine/eventLog';
import { SimSource } from '../../src/engine/SimSource';
import { frameToMs } from '../../src/engine/simCore';
import {
  S_BATTERY,
  S_MOTOR_AMPS,
  S_PATH_ID,
  S_SERIAL,
  S_STATE_CODE,
  S_VX,
  S_VZ,
  S_X,
  S_YAW,
  S_Z,
  SampleRingReader,
} from '../../src/engine/simProtocol';
import { CommandRejectReason, CommandState, type CommandAck, type OperatorCommand } from '../../src/engine/types';
import { InlineSimLink } from './support/inlineSimLink';

const FRAME_S = 1 / SIM_TICK_HZ;
/** The smoothness gate: no rendered position moves further than this in one display frame. */
const MAX_FRAME_DELTA_M = MAX_SPEED_MPS * FRAME_S * 1.5;

/**
 * SimSource driven by the in-process simulation, one 60 Hz display frame at
 * a time, on injected clocks. Fake timers carry the maintenance interval and
 * command timeouts on the same time line.
 */
class Bench {
  readonly log = new EventLog();
  readonly link = new InlineSimLink();
  readonly source: SimSource;
  readonly frame = new Float32Array(TELEMETRY_BUFFER_LENGTH);
  /** Every sample the simulation publishes, read independently of the source. */
  readonly tap: SampleRingReader;
  displayFrame = 0;
  nowMs = 0;
  private timerMs = 0;
  private readonly deliverEvery: number;

  constructor(fleetSize: number, deliverEvery = 1) {
    this.deliverEvery = deliverEvery;
    this.source = new SimSource({
      log: this.log,
      link: this.link,
      seed: INCIDENT_SEED,
      fleetSize,
      now: () => this.nowMs,
      wallNow: () => this.nowMs,
    });
    this.source.start();
    this.tap = new SampleRingReader(this.link.ring);
  }

  /** Advances one display frame, delivers what the worker would have posted, and renders. */
  tick(onSample?: (data: Float64Array, offset: number) => void): void {
    this.displayFrame++;
    this.nowMs = frameToMs(this.displayFrame);
    this.link.wallMs = this.nowMs;
    const whole = Math.floor(this.nowMs);
    vi.advanceTimersByTime(whole - this.timerMs);
    this.timerMs = whole;
    if (this.displayFrame % this.deliverEvery === 0) {
      this.link.advanceTo(this.displayFrame);
      this.tap.begin();
      while (this.tap.next()) onSample?.(this.tap.data, this.tap.offset);
    }
    this.source.readInto(this.frame, this.nowMs);
  }

  flags(slot: number): number {
    return this.frame[slot * FLOATS_PER_SLOT + FIELD_SLOT_FLAGS];
  }

  isLive(slot: number): boolean {
    return (this.flags(slot) & (SLOT_FLAG_OCCUPIED | SLOT_FLAG_STALE)) === SLOT_FLAG_OCCUPIED;
  }

  events(type: LogEvent['type']): LogEvent[] {
    const out: LogEvent[] = [];
    for (let i = 0; i < this.log.length; i++) {
      const e = this.log.at(i);
      if (e?.type === type) out.push(e);
    }
    return out;
  }
}

function useFakeTimers(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

interface Smoothness {
  maxRatio: number;
  maxDeltaM: number;
  atFrame: number;
  atSlot: number;
  messagesPerSecond: number;
  meanLatencyMs: number;
  dropped: number;
  live: number;
  stale: number;
}

/** Largest frame-to-frame rendered displacement of any live robot, as a multiple of maxSpeed × frameTime. */
function measureSmoothness(deliverEvery: number, seconds: number): Smoothness {
  const bench = new Bench(INCIDENT_FLEET_SIZE, deliverEvery);
  const prevX = new Float64Array(MAX_SLOTS);
  const prevZ = new Float64Array(MAX_SLOTS);
  const prevLive = new Uint8Array(MAX_SLOTS);
  let maxDelta = 0;
  let atFrame = -1;
  let atSlot = -1;
  for (let f = 0; f < seconds * SIM_TICK_HZ; f++) {
    bench.tick();
    for (let slot = 0; slot < MAX_SLOTS; slot++) {
      const base = slot * FLOATS_PER_SLOT;
      const live = bench.isLive(slot);
      const x = bench.frame[base + FIELD_X];
      const z = bench.frame[base + FIELD_Z];
      if (live && prevLive[slot] === 1) {
        const d = Math.hypot(x - prevX[slot], z - prevZ[slot]);
        if (d > maxDelta) {
          maxDelta = d;
          atFrame = bench.displayFrame;
          atSlot = slot;
        }
      }
      prevX[slot] = x;
      prevZ[slot] = z;
      prevLive[slot] = live ? 1 : 0;
    }
  }
  const stats = bench.source.getStats();
  bench.source.stop();
  return {
    maxRatio: maxDelta / (MAX_SPEED_MPS * FRAME_S),
    maxDeltaM: maxDelta,
    atFrame,
    atSlot,
    messagesPerSecond: stats.messagesPerSecond,
    meanLatencyMs: stats.meanLatencyMs,
    dropped: stats.droppedMessages,
    live: stats.liveRobotCount,
    stale: stats.staleRobotCount,
  };
}

describe('SimSource: smoothness, 128 robots, 60 s', () => {
  useFakeTimers();

  it.each([
    { deliverEvery: 1, label: 'worker delivers every frame' },
    { deliverEvery: 3, label: 'worker delivers every 3rd frame (50 ms batches)' },
  ])('no rendered position moves more than maxSpeed × frameTime × 1.5 per frame: $label', ({ deliverEvery, label }) => {
    const r = measureSmoothness(deliverEvery, 60);
    console.log(
      `${label}: max delta ${(r.maxDeltaM * 1000).toFixed(2)} mm/frame = ${r.maxRatio.toFixed(3)} × maxSpeed × frameTime ` +
        `(limit 1.5, slot ${r.atSlot}, frame ${r.atFrame}); ${r.messagesPerSecond.toFixed(0)} msg/s, ` +
        `mean latency ${r.meanLatencyMs.toFixed(1)} ms, dropped ${r.dropped}, live ${r.live}, stale ${r.stale}`,
    );
    expect(r.maxDeltaM).toBeLessThanOrEqual(MAX_FRAME_DELTA_M);
    expect(r.messagesPerSecond).toBeGreaterThan(INCIDENT_FLEET_SIZE * 10 * 0.95);
    expect(r.messagesPerSecond).toBeLessThan(INCIDENT_FLEET_SIZE * 10 * 1.05);
    expect(r.dropped).toBe(0);
    expect(r.live).toBe(INCIDENT_FLEET_SIZE);
    expect(r.stale).toBe(0);
  }, 60_000);
});

// ─── Churn: robots leave, new robots join, slots recycle ─────────────────────

const REMOVE_AT_FRAME = 20 * SIM_TICK_HZ;
const FIRST_JOIN_AT_FRAME = 25 * SIM_TICK_HZ;
const SECOND_JOIN_AT_FRAME = 35 * SIM_TICK_HZ;
const CHURN_END_FRAME = 40 * SIM_TICK_HZ;
const CHURN_COUNT = 20;

interface FirstPose {
  serial: number;
  slot: number;
  /** Fields of the robot's first published sample, as float32, in FIELD_X..FIELD_PATH_ID order. */
  sample: Float32Array;
  /** The first rendered frame in which the slot was occupied by this robot, same fields. */
  rendered: Float32Array | null;
  /** Rendered with the occupied flag at any point between joining and its first sample. */
  occupiedBeforeFirstSample: boolean;
  staleOnFirstFrame: boolean;
}

interface ChurnRun {
  jsonl: string;
  frameHash: number;
  removedSlots: number[];
  firstJoinSlots: number[];
  secondJoinSlots: number[];
  secondJoinPoses: FirstPose[];
  /** For each removed robot: ms from its last message to the first frame that rendered it stale. */
  staleLatencyMs: number[];
  /** For each removed robot: arrival of its last message, ms. */
  lastSampleMs: number[];
  /** Frames in which a slot's stale flag disagreed with (now − lastSeen > threshold). */
  staleMismatches: number;
  maxLiveDeltaM: number;
  occupiedAtEnd: number;
  highestOccupiedSlot: number;
}

const SAMPLE_TO_FIELD: readonly [number, number][] = [
  [S_X, FIELD_X],
  [S_Z, FIELD_Z],
  [S_YAW, FIELD_YAW],
  [S_VX, FIELD_VX],
  [S_VZ, FIELD_VZ],
  [S_BATTERY, FIELD_BATTERY],
  [S_MOTOR_AMPS, FIELD_MOTOR_AMPS],
  [S_STATE_CODE, FIELD_STATE_CODE],
  [S_PATH_ID, FIELD_PATH_ID],
];

function fnv(h: number, words: Int32Array): number {
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i], 16777619) >>> 0;
  return h;
}

function slotOf(bench: Bench, robotId: string): number {
  for (let i = bench.log.length - 1; i >= 0; i--) {
    const e = bench.log.at(i);
    if (e?.type === 'ROBOT_JOINED' && e.robotId === robotId) return e.slot;
  }
  return -1;
}

/**
 * 128 robots. At 20 s, 20 of them stop publishing and leave the simulation.
 * At 25 s, 20 new robots join while the departed robots' slots are still in
 * their grace period. At 35 s, after the grace period, 20 more join and take
 * the recycled slots.
 */
function runChurn(): ChurnRun {
  const bench = new Bench(INCIDENT_FLEET_SIZE);
  const words = new Int32Array(bench.frame.buffer);
  const core = bench.link.core;
  const removedSerials: number[] = [];
  for (let k = 0; k < CHURN_COUNT; k++) removedSerials.push(3 + 6 * k);
  const removedSlots = removedSerials.map((s) => slotOf(bench, `AMR-${String(s + 1).padStart(3, '0')}`));

  const lastSampleMs = new Float64Array(MAX_SLOTS);
  const firstStaleMs = new Float64Array(MAX_SLOTS).fill(NaN);
  const firstJoinSlots: number[] = [];
  const secondJoinSlots: number[] = [];
  const poses = new Map<number, FirstPose>();
  const prevX = new Float64Array(MAX_SLOTS);
  const prevZ = new Float64Array(MAX_SLOTS);
  const prevLive = new Uint8Array(MAX_SLOTS);
  let hash = 2166136261;
  let staleMismatches = 0;
  let maxLiveDelta = 0;
  let sampleArrivalMs = 0;

  const onSample = (data: Float64Array, o: number): void => {
    const serial = data[o + S_SERIAL];
    const pose = poses.get(serial);
    if (pose !== undefined && pose.sample.length === 0) {
      const sample = new Float32Array(FIELD_PATH_ID + 1);
      for (const [s, f] of SAMPLE_TO_FIELD) sample[f] = data[o + s];
      pose.sample = sample;
    }
    const slot = removedSerials.includes(serial) ? removedSlots[removedSerials.indexOf(serial)] : -1;
    if (slot !== -1) lastSampleMs[slot] = sampleArrivalMs;
  };

  while (bench.displayFrame < CHURN_END_FRAME) {
    const next = bench.displayFrame + 1;
    if (next === REMOVE_AT_FRAME) for (const s of removedSerials) core.removeRobot(s);
    if (next === FIRST_JOIN_AT_FRAME || next === SECOND_JOIN_AT_FRAME) {
      for (let k = 0; k < CHURN_COUNT; k++) {
        const entry = core.addRobot();
        if (entry === undefined) throw new Error('simulation refused a robot');
        poses.set(entry.serial, {
          serial: entry.serial,
          slot: -1,
          sample: new Float32Array(0),
          rendered: null,
          occupiedBeforeFirstSample: false,
          staleOnFirstFrame: false,
        });
      }
    }
    sampleArrivalMs = frameToMs(next);
    bench.tick(onSample);

    if (next === FIRST_JOIN_AT_FRAME || next === SECOND_JOIN_AT_FRAME) {
      const into = next === FIRST_JOIN_AT_FRAME ? firstJoinSlots : secondJoinSlots;
      for (const pose of poses.values()) {
        if (pose.slot !== -1) continue;
        pose.slot = slotOf(bench, `AMR-${String(pose.serial + 1).padStart(3, '0')}`);
        into.push(pose.slot);
      }
    }

    for (const pose of poses.values()) {
      if (pose.slot === -1 || pose.rendered !== null) continue;
      const occupied = (bench.flags(pose.slot) & SLOT_FLAG_OCCUPIED) !== 0;
      if (pose.sample.length === 0) {
        if (occupied) pose.occupiedBeforeFirstSample = true;
        continue;
      }
      if (!occupied) continue;
      const base = pose.slot * FLOATS_PER_SLOT;
      pose.rendered = bench.frame.slice(base, base + FIELD_PATH_ID + 1);
      pose.staleOnFirstFrame = (bench.flags(pose.slot) & SLOT_FLAG_STALE) !== 0;
    }

    for (let slot = 0; slot < MAX_SLOTS; slot++) {
      const flags = bench.flags(slot);
      const base = slot * FLOATS_PER_SLOT;
      if ((flags & SLOT_FLAG_OCCUPIED) !== 0) {
        const silent = bench.nowMs - bench.frame[base + FIELD_LAST_SEEN_MS];
        const stale = (flags & SLOT_FLAG_STALE) !== 0;
        // Last-seen is stored as float32: skip the boundary itself.
        if (Math.abs(silent - STALE_THRESHOLD_MS) > 0.01 && stale !== silent > STALE_THRESHOLD_MS) staleMismatches++;
        if (stale && Number.isNaN(firstStaleMs[slot]) && removedSlots.includes(slot)) firstStaleMs[slot] = bench.nowMs;
      }
      const live = bench.isLive(slot);
      const x = bench.frame[base + FIELD_X];
      const z = bench.frame[base + FIELD_Z];
      if (live && prevLive[slot] === 1) maxLiveDelta = Math.max(maxLiveDelta, Math.hypot(x - prevX[slot], z - prevZ[slot]));
      prevX[slot] = x;
      prevZ[slot] = z;
      prevLive[slot] = live ? 1 : 0;
    }
    hash = fnv(hash, words);
  }

  let occupiedAtEnd = 0;
  let highest = -1;
  for (let slot = 0; slot < MAX_SLOTS; slot++) {
    if ((bench.flags(slot) & SLOT_FLAG_OCCUPIED) !== 0) {
      occupiedAtEnd++;
      highest = slot;
    }
  }
  bench.source.stop();
  return {
    jsonl: bench.log.toJsonLines(),
    frameHash: hash,
    removedSlots,
    firstJoinSlots,
    secondJoinSlots,
    secondJoinPoses: [...poses.values()].filter((p) => secondJoinSlots.includes(p.slot)),
    staleLatencyMs: removedSlots.map((slot) => firstStaleMs[slot] - lastSampleMs[slot]),
    lastSampleMs: removedSlots.map((slot) => lastSampleMs[slot]),
    staleMismatches,
    maxLiveDeltaM: maxLiveDelta,
    occupiedAtEnd,
    highestOccupiedSlot: highest,
  };
}

describe('SimSource: churn and slot recycling', () => {
  useFakeTimers();
  let run: ChurnRun;
  let events: LogEvent[];

  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    run = runChurn();
    vi.useRealTimers();
    events = run.jsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LogEvent);
  }, 60_000);

  it('renders a departed robot stale one frame after the threshold, never live after it', () => {
    const latency = run.staleLatencyMs;
    console.log(
      `stale after last message: min ${Math.min(...latency).toFixed(1)} ms, max ${Math.max(...latency).toFixed(1)} ms ` +
        `(threshold ${STALE_THRESHOLD_MS} ms, one frame ${(1000 / SIM_TICK_HZ).toFixed(1)} ms); flag mismatches ${run.staleMismatches}`,
    );
    for (const ms of latency) {
      expect(ms).toBeGreaterThan(STALE_THRESHOLD_MS);
      expect(ms).toBeLessThanOrEqual(STALE_THRESHOLD_MS + 1000 / SIM_TICK_HZ + 1e-6);
    }
    expect(run.staleMismatches).toBe(0);
  });

  it('holds departed slots through the grace period, then frees them', () => {
    expect(run.firstJoinSlots).toHaveLength(CHURN_COUNT);
    for (const slot of run.firstJoinSlots) expect(run.removedSlots).not.toContain(slot);
    const left = events.filter((e) => e.type === 'ROBOT_LEFT');
    expect(left.map((e) => (e as { slot: number }).slot).sort((a, b) => a - b)).toEqual([...run.removedSlots].sort((a, b) => a - b));
    for (const e of left) {
      const k = run.removedSlots.indexOf((e as { slot: number }).slot);
      const held = e.atMs - run.lastSampleMs[k];
      expect(held).toBeGreaterThan(SLOT_GRACE_PERIOD_MS);
      expect(held).toBeLessThanOrEqual(SLOT_GRACE_PERIOD_MS + 1000 / SIM_TICK_HZ + 1e-6);
    }
  });

  it('gives the recycled slots to the next robots to join', () => {
    expect([...run.secondJoinSlots].sort((a, b) => a - b)).toEqual([...run.removedSlots].sort((a, b) => a - b));
    expect(run.occupiedAtEnd).toBe(INCIDENT_FLEET_SIZE + CHURN_COUNT);
    expect(run.highestOccupiedSlot).toBe(INCIDENT_FLEET_SIZE + CHURN_COUNT - 1);
    for (const slot of run.secondJoinSlots) {
      const leftAt = events.findIndex((e) => e.type === 'ROBOT_LEFT' && e.slot === slot);
      const joinedAt = events.findIndex((e, i) => i > leftAt && e.type === 'ROBOT_JOINED' && e.slot === slot);
      expect(leftAt).toBeGreaterThan(-1);
      expect(joinedAt).toBeGreaterThan(leftAt);
    }
  });

  it('leaks nothing from the previous robot into a recycled slot', () => {
    let worst = 0;
    for (const pose of run.secondJoinPoses) {
      expect(pose.occupiedBeforeFirstSample).toBe(false);
      expect(pose.staleOnFirstFrame).toBe(false);
      expect(pose.rendered).not.toBeNull();
      // The first rendered pose is the new robot's first sample, bit for bit.
      expect(Array.from(pose.rendered ?? [])).toEqual(Array.from(pose.sample));
      const prev = events.filter((e) => e.type === 'ROBOT_JOINED' && e.slot === pose.slot);
      expect(prev.length).toBe(2);
      worst = Math.max(worst, ...Array.from(pose.rendered ?? []).map((v, i) => Math.abs(v - pose.sample[i])));
    }
    const stateChanges = events.filter((e) => e.type === 'STATE_CHANGED' && run.secondJoinSlots.includes(e.slot));
    console.log(
      `recycled slots ${run.secondJoinSlots.length}/${CHURN_COUNT}; first rendered pose vs first sample, worst field difference ${worst}; ` +
        `max live frame delta through churn ${(run.maxLiveDeltaM * 1000).toFixed(2)} mm (limit ${(MAX_FRAME_DELTA_M * 1000).toFixed(2)}); ` +
        `spurious state changes ${stateChanges.length}`,
    );
    expect(stateChanges).toHaveLength(0);
    expect(run.maxLiveDeltaM).toBeLessThanOrEqual(MAX_FRAME_DELTA_M);
  });

  it('is deterministic: two runs produce byte-identical event logs and rendered frames', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const again = runChurn();
    const counts = new Map<string, number>();
    for (const e of events) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
    console.log(
      `event log: ${events.length} events, ${run.jsonl.length} bytes, identical ${again.jsonl === run.jsonl}; ` +
        `rendered frame hash ${run.frameHash.toString(16)} vs ${again.frameHash.toString(16)} over ${CHURN_END_FRAME} frames; ` +
        [...counts].map(([k, v]) => `${k} ${v}`).join(', '),
    );
    expect(again.jsonl).toBe(run.jsonl);
    expect(again.frameHash).toBe(run.frameHash);
  }, 60_000);
});

// ─── Flags the source does not own ───────────────────────────────────────────

describe('SimSource: readInto', () => {
  useFakeTimers();

  it('preserves the selected bit and leaves empty slots unoccupied', () => {
    const bench = new Bench(4);
    for (let f = 0; f < 30; f++) bench.tick();
    bench.frame[FIELD_SLOT_FLAGS] = SLOT_FLAG_OCCUPIED | SLOT_FLAG_SELECTED;
    bench.frame[100 * FLOATS_PER_SLOT + FIELD_SLOT_FLAGS] = SLOT_FLAG_SELECTED | SLOT_FLAG_STALE;
    bench.tick();
    expect(bench.flags(0)).toBe(SLOT_FLAG_OCCUPIED | SLOT_FLAG_SELECTED);
    expect(bench.flags(100)).toBe(SLOT_FLAG_SELECTED);
    expect(bench.source.getRobotMetadata(0)?.robotId).toBe('AMR-001');
    expect(bench.source.getRobotMetadata(100)).toBeUndefined();
    bench.source.stop();
  });
});

// ─── Commands ────────────────────────────────────────────────────────────────

function approve(commandId: string): OperatorCommand {
  return { type: 'APPROVE_PATH', commandId, incidentId: 'INC-1', pathId: 1 };
}

/** Lets resolved promises run their callbacks. */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

function track(promise: Promise<CommandAck>): { ack: CommandAck | null } {
  const box: { ack: CommandAck | null } = { ack: null };
  void promise.then((ack) => {
    box.ack = ack;
  });
  return box;
}

describe('SimSource: commands', () => {
  useFakeTimers();

  it('stays unresolved until the fleet manager acknowledges', async () => {
    const bench = new Bench(4);
    bench.tick();
    const box = track(bench.source.sendCommand(approve('c1')));
    let settledAtFrame = -1;
    for (let f = 0; f < 30 && settledAtFrame === -1; f++) {
      bench.tick();
      await drainMicrotasks();
      if (box.ack !== null) settledAtFrame = bench.displayFrame;
    }
    expect(box.ack?.state).toBe(CommandState.ACKNOWLEDGED);
    expect(settledAtFrame).toBe(1 + 9);
    const types = bench.events('COMMAND_SENT').concat(bench.events('COMMAND_ACKNOWLEDGED')).map((e) => e.type);
    expect(types).toEqual(['COMMAND_SENT', 'COMMAND_ACKNOWLEDGED']);
    bench.source.stop();
  });

  it('rejects with TIMEOUT at 3000 ms when no acknowledgement arrives', async () => {
    const bench = new Bench(4);
    bench.link.dropCommands = true;
    const box = track(bench.source.sendCommand(approve('c2')));
    while (bench.displayFrame < 179) bench.tick();
    await drainMicrotasks();
    expect(bench.nowMs).toBeLessThan(3000);
    expect(box.ack).toBeNull();
    bench.tick();
    expect(bench.nowMs).toBe(3000);
    await drainMicrotasks();
    expect(box.ack).toMatchObject({ state: CommandState.REJECTED, reason: CommandRejectReason.TIMEOUT });
    expect(bench.events('COMMAND_REJECTED')).toHaveLength(1);
    expect(bench.events('COMMAND_ACKNOWLEDGED')).toHaveLength(0);
    bench.source.stop();
  });

  it('logs an acknowledgement after the timeout as late, and keeps the rejection', async () => {
    const bench = new Bench(4);
    const box = track(bench.source.sendCommand(approve('c3')));
    // The worker stalls: time passes, the simulation does not.
    bench.nowMs = 3000;
    vi.advanceTimersByTime(3000);
    await drainMicrotasks();
    expect(box.ack?.state).toBe(CommandState.REJECTED);
    bench.link.advanceTo(20);
    await drainMicrotasks();
    expect(box.ack?.state).toBe(CommandState.REJECTED);
    expect(bench.events('COMMAND_LATE_ACK')).toHaveLength(1);
    expect(bench.events('COMMAND_ACKNOWLEDGED')).toHaveLength(0);
    bench.source.stop();
  });

  it('rejects in-flight commands with DISCONNECTED on stop, and new ones after it', async () => {
    const bench = new Bench(4);
    const box = track(bench.source.sendCommand(approve('c4')));
    bench.source.stop();
    await drainMicrotasks();
    expect(box.ack).toMatchObject({ state: CommandState.REJECTED, reason: CommandRejectReason.DISCONNECTED });
    const after = await bench.source.sendCommand(approve('c5'));
    expect(after).toMatchObject({ state: CommandState.REJECTED, reason: CommandRejectReason.DISCONNECTED });
    expect(bench.source.getStats().connected).toBe(false);
  });

  it('refuses a duplicate command id while the first is in flight', async () => {
    const bench = new Bench(4);
    track(bench.source.sendCommand(approve('c6')));
    const dup = await bench.source.sendCommand(approve('c6'));
    expect(dup).toMatchObject({ state: CommandState.REJECTED, reason: CommandRejectReason.REFUSED });
    bench.source.stop();
  });
});
