import { describe, expect, it } from 'vitest';
import { ClockSync, RollingMedian } from '../../src/engine/clockSync';
import { CLOCK_SYNC_WINDOW } from '../../src/engine/constants';
import { FLEET_CLOCK_EPOCH_MS, Prng } from '../../src/engine/simCore';

const OFFSET_MS = 5000;
const TRANSIT_MS = 30;
const JITTER_MS = 25;
const PUBLISH_PERIOD_MS = 100;
const TOLERANCE_MS = 10;

function naiveMedian(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >>> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Uniform in [−JITTER_MS, +JITTER_MS). */
function jitter(rng: Prng): number {
  return (rng.next() * 2 - 1) * JITTER_MS;
}

interface Convergence {
  /** Samples until the estimate entered the tolerance and never left it. */
  samples: number;
  /** Largest error at or after that point, ms. */
  maxErrorAfterMs: number;
  /** Largest error over the second half of the run, ms. */
  steadyMaxErrorMs: number;
}

/** Feeds `count` samples and measures how the estimate settles on `truth`. */
function converge(count: number, feed: (k: number) => void, estimate: () => number, truth: number): Convergence {
  const errors: number[] = [];
  for (let k = 0; k < count; k++) {
    feed(k);
    errors.push(Math.abs(estimate() - truth));
  }
  let settled = count;
  while (settled > 0 && errors[settled - 1] < TOLERANCE_MS) settled--;
  let maxAfter = 0;
  for (let k = settled; k < count; k++) maxAfter = Math.max(maxAfter, errors[k]);
  let steady = 0;
  for (let k = count >>> 1; k < count; k++) steady = Math.max(steady, errors[k]);
  return { samples: settled + 1, maxErrorAfterMs: maxAfter, steadyMaxErrorMs: steady };
}

describe('RollingMedian', () => {
  it.each([1, 2, 7, 16, CLOCK_SYNC_WINDOW])('matches a naive median at every step, window %i', (window) => {
    const rng = new Prng(window);
    const median = new RollingMedian(window);
    const recent: number[] = [];
    for (let k = 0; k < 2000; k++) {
      // Duplicates on purpose: integer values collide often.
      const value = rng.int(50) - 25;
      median.add(value);
      recent.push(value);
      if (recent.length > window) recent.shift();
      expect(median.median()).toBe(naiveMedian(recent));
    }
    expect(median.count).toBe(window);
  });

  it('is NaN when empty and after clear', () => {
    const median = new RollingMedian(8);
    expect(median.median()).toBeNaN();
    median.add(3);
    median.clear();
    expect(median.median()).toBeNaN();
    median.add(9);
    expect(median.median()).toBe(9);
  });
});

describe('ClockSync', () => {
  const sourceAt = (k: number): number => FLEET_CLOCK_EPOCH_MS + k * PUBLISH_PERIOD_MS;
  // The source clock runs OFFSET_MS behind the authoritative clock.
  const toTruth = (sourceMs: number): number => sourceMs - FLEET_CLOCK_EPOCH_MS + OFFSET_MS;

  it(`one-way: converges within ${TOLERANCE_MS} ms of offset + transit under ±${JITTER_MS} ms jitter`, () => {
    const clock = new ClockSync();
    const rng = new Prng(74);
    const truth = OFFSET_MS - FLEET_CLOCK_EPOCH_MS + TRANSIT_MS;
    const result = converge(
      600,
      (k) => clock.addOneWay(sourceAt(k), toTruth(sourceAt(k)) + TRANSIT_MS + jitter(rng)),
      () => clock.offsetMs,
      truth,
    );
    console.log(
      `one-way: within ${TOLERANCE_MS} ms after ${result.samples} samples (${result.samples * PUBLISH_PERIOD_MS} ms at 10 Hz), ` +
        `max error after ${result.maxErrorAfterMs.toFixed(2)} ms, ` +
        `steady-state max ${result.steadyMaxErrorMs.toFixed(2)} ms`,
    );
    expect(result.samples).toBeLessThanOrEqual(20);
    expect(result.maxErrorAfterMs).toBeLessThan(TOLERANCE_MS);
  });

  it('one-way: ignores 5% of samples delayed by 500 ms', () => {
    const clock = new ClockSync();
    const rng = new Prng(7);
    const truth = OFFSET_MS - FLEET_CLOCK_EPOCH_MS + TRANSIT_MS;
    const result = converge(
      600,
      (k) => {
        const late = rng.next() < 0.05 ? 500 : 0;
        clock.addOneWay(sourceAt(k), toTruth(sourceAt(k)) + TRANSIT_MS + jitter(rng) + late);
      },
      () => clock.offsetMs,
      truth,
    );
    console.log(`one-way with 5% late by 500 ms: steady-state max ${result.steadyMaxErrorMs.toFixed(2)} ms`);
    expect(result.maxErrorAfterMs).toBeLessThan(TOLERANCE_MS);
  });

  it(`round trip: converges within ${TOLERANCE_MS} ms of the true offset and separates transit delay`, () => {
    const clock = new ClockSync();
    const rng = new Prng(3);
    const truth = OFFSET_MS - FLEET_CLOCK_EPOCH_MS;
    const result = converge(
      120,
      (k) => {
        // Client sends on the authoritative clock; each leg has its own jitter.
        const clientSend = OFFSET_MS + k * 1000;
        const serverReceive = clientSend - truth + TRANSIT_MS + jitter(rng);
        const serverSend = serverReceive + 2;
        const clientReceive = serverSend + truth + TRANSIT_MS + jitter(rng);
        clock.addRoundTrip(clientSend, serverReceive, serverSend, clientReceive);
        const src = sourceAt(k);
        clock.addOneWay(src, toTruth(src) + TRANSIT_MS + jitter(rng));
      },
      () => clock.offsetMs,
      truth,
    );
    console.log(
      `round trip: within ${TOLERANCE_MS} ms after ${result.samples} round trips, max error after ${result.maxErrorAfterMs.toFixed(2)} ms, ` +
        `steady-state max ${result.steadyMaxErrorMs.toFixed(2)} ms, transit estimate ${clock.transitDelayMs.toFixed(2)} ms (true ${TRANSIT_MS})`,
    );
    expect(result.maxErrorAfterMs).toBeLessThan(TOLERANCE_MS);
    expect(Math.abs(clock.transitDelayMs - TRANSIT_MS)).toBeLessThan(TOLERANCE_MS);
  });

  it('converts source time to authoritative time with the estimated offset', () => {
    const clock = new ClockSync();
    expect(clock.offsetMs).toBeNaN();
    expect(clock.transitDelayMs).toBeNaN();
    clock.addOneWay(FLEET_CLOCK_EPOCH_MS, 1250);
    expect(clock.toAuthoritative(FLEET_CLOCK_EPOCH_MS + 100)).toBe(1350);
    expect(clock.sampleCount).toBe(1);
  });

  it('forgets everything on reset, so a new offset takes over at once', () => {
    const clock = new ClockSync();
    for (let k = 0; k < 50; k++) clock.addOneWay(k * 100, k * 100 + 5000);
    clock.reset();
    expect(clock.offsetMs).toBeNaN();
    clock.addOneWay(0, -2000);
    expect(clock.offsetMs).toBe(-2000);
  });
});
