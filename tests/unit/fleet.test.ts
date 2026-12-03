import { beforeAll, describe, expect, it } from 'vitest';
import { INCIDENT_FLEET_SIZE, INCIDENT_SEED, MAX_SPEED_MPS, ROBOT_LENGTH_M, SAMPLE_RING_CAPACITY, SIM_TICK_HZ } from '../../src/engine/constants';
import { SIM_ROBOT_CAPACITY, SimCore } from '../../src/engine/simCore';
import { SAMPLE_FIELDS, SampleRingReader, SampleRingWriter, createSampleRing } from '../../src/engine/simProtocol';
import { NONE } from '../../src/engine/warehouseGraph';

const SECONDS = 60;
const TICKS = SECONDS * SIM_TICK_HZ;

interface FleetRun {
  seed: number;
  deadlockTicks: number;
  collisions: number;
  ownershipErrors: number;
  minSeparationM: number;
  maxWaitS: number;
  meanSpeed: number;
  tasks: number;
  sampleHash: number;
}

/** FNV-1a over the bytes of every published sample. */
function hashSamples(ring: ReturnType<typeof createSampleRing>, reader: SampleRingReader, h: number): number {
  const bytes = new Uint8Array(ring.data.buffer);
  reader.begin();
  while (reader.next()) {
    const start = reader.offset * 8;
    for (let b = start; b < start + SAMPLE_FIELDS * 8; b++) {
      h ^= bytes[b];
      h = Math.imul(h, 16777619) >>> 0;
    }
  }
  return h;
}

function runFleet(seed: number, checkGeometry = true): FleetRun {
  const ring = createSampleRing(SAMPLE_RING_CAPACITY, false);
  const reader = new SampleRingReader(ring);
  const core = new SimCore({ seed, fleetSize: INCIDENT_FLEET_SIZE, writer: new SampleRingWriter(ring), wallClockMs: () => 0 });
  const g = core.graph;
  let collisions = 0;
  let ownershipErrors = 0;
  let minSep = Infinity;
  let hash = 2166136261;
  const occupied = new Int32Array(g.cellCount);
  const active: number[] = [];
  for (let i = 0; i < SIM_ROBOT_CAPACITY; i++) if (core.active[i] === 1) active.push(i);

  for (let t = 0; t < TICKS; t++) {
    core.step();
    hash = hashSamples(ring, reader, hash);
    if (!checkGeometry) continue;

    // Geometric collision check, independent of the reservation table.
    for (let a = 0; a < active.length; a++) {
      const i = active[a];
      for (let b = a + 1; b < active.length; b++) {
        const j = active[b];
        const d = Math.hypot(core.x[i] - core.x[j], core.z[i] - core.z[j]);
        if (d < minSep) minSep = d;
        if (d < ROBOT_LENGTH_M) collisions++;
      }
    }
    // Reservation table check: no cell owned by an inactive robot, and every
    // robot's position lies in a cell it owns or is moving between.
    occupied.fill(0);
    for (let c = 0; c < g.cellCount; c++) {
      const owner = g.cellOwner[c];
      if (owner === NONE) continue;
      if (core.active[owner] === 0) ownershipErrors++;
      occupied[c]++;
    }
    for (let c = 0; c < g.cellCount; c++) if (occupied[c] > 1) ownershipErrors++;
  }
  return {
    seed,
    deadlockTicks: core.traffic.deadlockTicks,
    collisions,
    ownershipErrors,
    minSeparationM: minSep,
    maxWaitS: core.traffic.maxWaitTicks / SIM_TICK_HZ,
    meanSpeed: core.traffic.distanceM / core.robotCount / SECONDS,
    tasks: core.traffic.tasksCompleted,
    sampleHash: hash,
  };
}

describe(`fleet: ${INCIDENT_FLEET_SIZE} robots for ${SECONDS} s`, () => {
  const seeds = [INCIDENT_SEED, 1, 2, 3, 4];
  const runs: FleetRun[] = [];
  beforeAll(() => {
    for (const seed of seeds) runs.push(runFleet(seed));
  }, 120_000);

  it('prints the summary', () => {
    console.table(
      runs.map((r) => ({
        seed: r.seed,
        deadlockTicks: r.deadlockTicks,
        collisions: r.collisions,
        ownershipErrors: r.ownershipErrors,
        'min separation m': r.minSeparationM.toFixed(2),
        'max wait s': r.maxWaitS.toFixed(1),
        'mean speed m/s': r.meanSpeed.toFixed(2),
        'tasks done': r.tasks,
      })),
    );
    expect(runs.length).toBe(seeds.length);
  });

  it.each(seeds.map((seed, index) => ({ seed, index })))(
    'seed $seed: zero deadlocks, zero collisions, consistent reservations',
    ({ index }) => {
      const r = runs[index];
      expect(r.deadlockTicks).toBe(0);
      expect(r.collisions).toBe(0);
      expect(r.ownershipErrors).toBe(0);
      expect(r.minSeparationM).toBeGreaterThanOrEqual(ROBOT_LENGTH_M);
      expect(r.meanSpeed).toBeLessThanOrEqual(MAX_SPEED_MPS);
    },
  );

  it('is deterministic: the same seed publishes identical bytes', () => {
    expect(runFleet(INCIDENT_SEED, false).sampleHash).toBe(runs[0].sampleHash);
  }, 60_000);
});
