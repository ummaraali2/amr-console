import {
  FIELD_BATTERY,
  FIELD_MOTOR_AMPS,
  FIELD_PATH_ID,
  FIELD_STATE_CODE,
  FIELD_VX,
  FIELD_VZ,
  FIELD_X,
  FIELD_YAW,
  FIELD_Z,
  INTERPOLATION_HISTORY,
  MAX_SLOTS,
} from './constants';

const PI = Math.PI;
const TWO_PI = 2 * Math.PI;

/** Wraps an angle into (−π, π]. */
export function wrapAngle(a: number): number {
  let r = a % TWO_PI;
  if (r <= -PI) r += TWO_PI;
  else if (r > PI) r -= TWO_PI;
  return r;
}

/**
 * Interpolates from angle `a` to angle `b` along the shorter arc. Linear
 * interpolation of raw radians would turn a robot the long way round when
 * its heading crosses ±π.
 */
export function lerpAngle(a: number, b: number, t: number): number {
  return wrapAngle(a + wrapAngle(b - a) * t);
}

// Fields per history entry.
const H_TIME = 0; // authoritative session ms
const H_SRC = 1; // raw source ms, for ordering
const H_X = 2;
const H_Z = 3;
const H_YAW = 4;
const H_VX = 5;
const H_VZ = 6;
const H_BATTERY = 7;
const H_AMPS = 8;
const H_STATE = 9;
const H_PATH = 10;
const H_FIELDS = 11;
const H = INTERPOLATION_HISTORY;
const SLOT_STRIDE = H * H_FIELDS;

/**
 * Per-slot sample history and render-time interpolation.
 *
 * Holds the INTERPOLATION_HISTORY newest samples of each slot in one
 * Float64Array, so timestamps keep full precision (the float32 telemetry
 * buffer would quantize them; see SESSION_TIME_EXACT_LIMIT_MS). No
 * per-robot objects exist.
 *
 * Continuous fields (pose, velocity, battery, motor current) interpolate
 * linearly; yaw on the shortest arc. Discrete fields (state code, path id)
 * take the value of the sample at or before the render time, so a state
 * change appears in step with the pose it belongs to, not early.
 */
export class Interpolator {
  private readonly history = new Float64Array(MAX_SLOTS * SLOT_STRIDE);
  private readonly count = new Int32Array(MAX_SLOTS);
  private readonly head = new Int32Array(MAX_SLOTS);

  /** Forgets everything about `slot`. Call when a slot is assigned to a new robot. */
  reset(slot: number): void {
    this.count[slot] = 0;
    this.head[slot] = 0;
    this.history.fill(0, slot * SLOT_STRIDE, (slot + 1) * SLOT_STRIDE);
  }

  /** True once `slot` holds at least one sample. */
  hasPose(slot: number): boolean {
    return this.count[slot] > 0;
  }

  /** Authoritative time of the newest sample, or NaN if none. */
  newestTime(slot: number): number {
    if (this.count[slot] === 0) return NaN;
    return this.history[slot * SLOT_STRIDE + this.head[slot] * H_FIELDS + H_TIME];
  }

  /**
   * Adds a sample. Returns false, and stores nothing, if `srcMs` is not newer
   * than the newest sample already held: networks reorder, and a pose from
   * the past must not overwrite a newer one. Ordering uses the raw source
   * time, which is immune to clock-offset re-estimation. Allocates nothing.
   */
  push(
    slot: number,
    timeMs: number,
    srcMs: number,
    x: number,
    z: number,
    yaw: number,
    vx: number,
    vz: number,
    battery: number,
    motorAmps: number,
    stateCode: number,
    pathId: number,
  ): boolean {
    const n = this.count[slot];
    const base = slot * SLOT_STRIDE;
    let head = this.head[slot];
    if (n > 0 && srcMs <= this.history[base + head * H_FIELDS + H_SRC]) return false;
    if (n > 0) head = (head + 1) % H;
    const o = base + head * H_FIELDS;
    const h = this.history;
    h[o + H_TIME] = timeMs;
    h[o + H_SRC] = srcMs;
    h[o + H_X] = x;
    h[o + H_Z] = z;
    h[o + H_YAW] = yaw;
    h[o + H_VX] = vx;
    h[o + H_VZ] = vz;
    h[o + H_BATTERY] = battery;
    h[o + H_AMPS] = motorAmps;
    h[o + H_STATE] = stateCode;
    h[o + H_PATH] = pathId;
    this.head[slot] = head;
    this.count[slot] = n < H ? n + 1 : H;
    return true;
  }

  /**
   * Writes the state of `slot` at authoritative time `renderMs` into
   * `target` at `base` (fields X through PATH_ID). Interpolates between the
   * samples that bracket `renderMs`; holds the newest when `renderMs` is
   * later than every sample, and the oldest when it is earlier. Never
   * extrapolates. Requires `hasPose(slot)`. Allocates nothing.
   */
  sampleInto(slot: number, renderMs: number, target: Float32Array, base: number): void {
    const h = this.history;
    const n = this.count[slot];
    const head = this.head[slot];
    const sb = slot * SLOT_STRIDE;

    // Walk from newest to oldest for the first sample at or before renderMs.
    let older = -1;
    let newer = -1;
    for (let k = 0; k < n; k++) {
      const idx = (head - k + H) % H;
      if (h[sb + idx * H_FIELDS + H_TIME] <= renderMs) {
        older = idx;
        break;
      }
      newer = idx;
    }

    if (older === -1) {
      // Earlier than everything held: hold the oldest.
      this.copyEntry(sb + (newer) * H_FIELDS, target, base);
      return;
    }
    if (newer === -1) {
      // Later than everything held: hold the newest.
      this.copyEntry(sb + older * H_FIELDS, target, base);
      return;
    }

    const a = sb + older * H_FIELDS;
    const b = sb + newer * H_FIELDS;
    const ta = h[a + H_TIME];
    const t = (renderMs - ta) / (h[b + H_TIME] - ta);
    target[base + FIELD_X] = lerp(h[a + H_X], h[b + H_X], t);
    target[base + FIELD_Z] = lerp(h[a + H_Z], h[b + H_Z], t);
    target[base + FIELD_YAW] = lerpAngle(h[a + H_YAW], h[b + H_YAW], t);
    target[base + FIELD_VX] = lerp(h[a + H_VX], h[b + H_VX], t);
    target[base + FIELD_VZ] = lerp(h[a + H_VZ], h[b + H_VZ], t);
    target[base + FIELD_BATTERY] = lerp(h[a + H_BATTERY], h[b + H_BATTERY], t);
    target[base + FIELD_MOTOR_AMPS] = lerp(h[a + H_AMPS], h[b + H_AMPS], t);
    target[base + FIELD_STATE_CODE] = h[a + H_STATE];
    target[base + FIELD_PATH_ID] = h[a + H_PATH];
  }

  private copyEntry(o: number, target: Float32Array, base: number): void {
    const h = this.history;
    target[base + FIELD_X] = h[o + H_X];
    target[base + FIELD_Z] = h[o + H_Z];
    target[base + FIELD_YAW] = h[o + H_YAW];
    target[base + FIELD_VX] = h[o + H_VX];
    target[base + FIELD_VZ] = h[o + H_VZ];
    target[base + FIELD_BATTERY] = h[o + H_BATTERY];
    target[base + FIELD_MOTOR_AMPS] = h[o + H_AMPS];
    target[base + FIELD_STATE_CODE] = h[o + H_STATE];
    target[base + FIELD_PATH_ID] = h[o + H_PATH];
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
