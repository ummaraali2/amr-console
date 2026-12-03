import { describe, expect, it } from 'vitest';
import {
  FIELD_BATTERY,
  FIELD_PATH_ID,
  FIELD_STATE_CODE,
  FIELD_X,
  FIELD_YAW,
  FIELD_Z,
  FLOATS_PER_SLOT,
  INTERPOLATION_HISTORY,
} from '../../src/engine/constants';
import { Interpolator, lerpAngle, wrapAngle } from '../../src/engine/interpolator';

const DEG = Math.PI / 180;
const out = new Float32Array(FLOATS_PER_SLOT);

function push(interp: Interpolator, slot: number, t: number, x: number, yaw = 0, state = 0): boolean {
  return interp.push(slot, t, t, x, -x, yaw, 1, 0, 0.5, 2, state, 7);
}

describe('wrapAngle', () => {
  it('maps into (−π, π]', () => {
    expect(wrapAngle(Math.PI)).toBeCloseTo(Math.PI);
    expect(wrapAngle(-Math.PI)).toBeCloseTo(Math.PI);
    expect(wrapAngle(3 * Math.PI)).toBeCloseTo(Math.PI);
    expect(wrapAngle(190 * DEG)).toBeCloseTo(-170 * DEG);
    expect(wrapAngle(-190 * DEG)).toBeCloseTo(170 * DEG);
    expect(wrapAngle(720 * DEG + 10 * DEG)).toBeCloseTo(10 * DEG);
  });
});

describe('yaw interpolation across ±π', () => {
  it('turns from +170° to −170° through 180°, not through 0°', () => {
    const a = 170 * DEG;
    const b = -170 * DEG;
    const mid = lerpAngle(a, b, 0.5);
    expect(Math.abs(mid)).toBeCloseTo(Math.PI, 9);
    // Every intermediate heading stays within 10° of the wrap, i.e. on the 20° arc.
    for (let t = 0; t <= 1; t += 0.05) {
      expect(Math.abs(lerpAngle(a, b, t))).toBeGreaterThanOrEqual(170 * DEG - 1e-9);
    }
  });

  it('turns from −170° to +170° through 180° as well', () => {
    for (let t = 0; t <= 1; t += 0.05) {
      expect(Math.abs(lerpAngle(-170 * DEG, 170 * DEG, t))).toBeGreaterThanOrEqual(170 * DEG - 1e-9);
    }
  });

  it('does the same inside the interpolator', () => {
    const interp = new Interpolator();
    push(interp, 3, 0, 0, 175 * DEG);
    push(interp, 3, 100, 1, -175 * DEG);
    interp.sampleInto(3, 50, out, 0);
    expect(Math.abs(out[FIELD_YAW])).toBeCloseTo(Math.PI, 5);
  });

  it('takes the plain path when no wrap is involved', () => {
    expect(lerpAngle(10 * DEG, 50 * DEG, 0.5)).toBeCloseTo(30 * DEG);
  });
});

describe('Interpolator', () => {
  it('interpolates between the samples that bracket the render time', () => {
    const interp = new Interpolator();
    push(interp, 0, 0, 0);
    push(interp, 0, 100, 10);
    push(interp, 0, 200, 30);
    interp.sampleInto(0, 150, out, 0);
    expect(out[FIELD_X]).toBeCloseTo(20);
    expect(out[FIELD_Z]).toBeCloseTo(-20);
    interp.sampleInto(0, 25, out, 0);
    expect(out[FIELD_X]).toBeCloseTo(2.5);
  });

  it('holds the newest sample past the end and the oldest before the start, never extrapolating', () => {
    const interp = new Interpolator();
    push(interp, 0, 100, 1);
    push(interp, 0, 200, 2);
    interp.sampleInto(0, 1000, out, 0);
    expect(out[FIELD_X]).toBe(2);
    interp.sampleInto(0, 0, out, 0);
    expect(out[FIELD_X]).toBe(1);
  });

  it('takes discrete fields from the sample at or before the render time', () => {
    const interp = new Interpolator();
    push(interp, 0, 0, 0, 0, 0);
    push(interp, 0, 100, 1, 0, 2);
    interp.sampleInto(0, 99, out, 0);
    expect(out[FIELD_STATE_CODE]).toBe(0);
    interp.sampleInto(0, 100, out, 0);
    expect(out[FIELD_STATE_CODE]).toBe(2);
    expect(out[FIELD_PATH_ID]).toBe(7);
    expect(out[FIELD_BATTERY]).toBeCloseTo(0.5);
  });

  it('rejects samples that are not newer by source time', () => {
    const interp = new Interpolator();
    expect(push(interp, 0, 100, 1)).toBe(true);
    expect(push(interp, 0, 100, 2)).toBe(false);
    expect(push(interp, 0, 50, 3)).toBe(false);
    expect(push(interp, 0, 101, 4)).toBe(true);
    expect(interp.newestTime(0)).toBe(101);
  });

  it(`keeps the newest ${INTERPOLATION_HISTORY} samples`, () => {
    const interp = new Interpolator();
    for (let k = 0; k < 10; k++) push(interp, 0, k * 100, k);
    interp.sampleInto(0, 0, out, 0);
    expect(out[FIELD_X]).toBe(10 - INTERPOLATION_HISTORY);
  });

  it('forgets a slot completely on reset', () => {
    const interp = new Interpolator();
    push(interp, 5, 1000, 42);
    interp.reset(5);
    expect(interp.hasPose(5)).toBe(false);
    expect(Number.isNaN(interp.newestTime(5))).toBe(true);
    expect(push(interp, 5, 10, 1)).toBe(true);
    interp.sampleInto(5, 10, out, 0);
    expect(out[FIELD_X]).toBe(1);
  });

  it('keeps slots independent', () => {
    const interp = new Interpolator();
    push(interp, 0, 0, 5);
    push(interp, 1, 0, 9);
    interp.sampleInto(0, 0, out, 0);
    expect(out[FIELD_X]).toBe(5);
  });
});
