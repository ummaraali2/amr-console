import {
  DVR_FRAME_CAPACITY,
  DVR_FRAME_HZ,
  FIELD_SLOT_FLAGS,
  FLOATS_PER_SLOT,
  MAX_SLOTS,
  SLOT_FLAG_OCCUPIED,
  TELEMETRY_BUFFER_LENGTH,
} from './constants';

/** DVR frame number for authoritative session time `ms`. Integer arithmetic on the frame grid, never accumulation. */
export function dvrFrameAt(ms: number): number {
  return Math.floor((ms * DVR_FRAME_HZ) / 1000);
}

/**
 * The DVR: the last DVR_FRAME_CAPACITY rendered telemetry frames, as exact
 * copies of the telemetry buffer.
 *
 * Frames are keyed by DVR frame number (session time on a 1/DVR_FRAME_HZ
 * grid), not by arrival order. A frame stored at frame number k lives at
 * position k mod capacity. If recording paused (a background tab renders
 * nothing), the skipped numbers are simply absent: `has(k)` is false, and
 * the scrubber shows the gap rather than inventing what happened in it.
 *
 * Restoring copies stored floats back bit for bit. Scrubbing to frame k
 * yields identical bytes every time: no re-simulation, no interpolation.
 *
 * Memory: every position is sized for MAX_SLOTS, allocated once at
 * construction (capacity × MAX_SLOTS × FLOATS_PER_SLOT × 4 bytes, 44 MB at
 * the defaults). It is a single off-heap ArrayBuffer, so the garbage
 * collector never scans it. Recording copies only up to the highest
 * occupied slot.
 */
export class TelemetryRingBuffer {
  readonly capacity: number;
  private readonly frames: Float32Array;
  /** Frame number held at each position, or −1. */
  private readonly frameNumber: Float64Array;
  /** Session time of each held frame, ms. */
  private readonly frameTimeMs: Float64Array;
  /** Leading slots copied for each held frame. */
  private readonly slotCount: Int32Array;
  private newest = -1;

  constructor(capacity: number = DVR_FRAME_CAPACITY) {
    this.capacity = capacity;
    this.frames = new Float32Array(capacity * TELEMETRY_BUFFER_LENGTH);
    this.frameNumber = new Float64Array(capacity).fill(-1);
    this.frameTimeMs = new Float64Array(capacity);
    this.slotCount = new Int32Array(capacity);
  }

  /** Newest frame number recorded, or −1. */
  get newestFrame(): number {
    return this.newest;
  }

  /** Oldest frame number still held, or −1. Scans; call on discrete events, not per frame. */
  oldestFrame(): number {
    if (this.newest < 0) return -1;
    for (let k = Math.max(0, this.newest - this.capacity + 1); k <= this.newest; k++) {
      if (this.has(k)) return k;
    }
    return -1;
  }

  has(frame: number): boolean {
    if (frame < 0) return false;
    return this.frameNumber[frame % this.capacity] === frame;
  }

  /** Session time of a held frame, ms, or NaN. */
  timeOf(frame: number): number {
    return this.has(frame) ? this.frameTimeMs[frame % this.capacity] : NaN;
  }

  /**
   * Stores a copy of `source` (a full telemetry buffer) as frame `frame`.
   * Frame numbers must increase; a repeat or a step back is ignored, so the
   * render loop can call this every display frame regardless of refresh
   * rate. Allocates nothing.
   */
  record(frame: number, timeMs: number, source: Float32Array): void {
    if (frame <= this.newest) return;
    let n = 0;
    for (let slot = MAX_SLOTS - 1; slot >= 0; slot--) {
      if ((source[slot * FLOATS_PER_SLOT + FIELD_SLOT_FLAGS] & SLOT_FLAG_OCCUPIED) !== 0) {
        n = slot + 1;
        break;
      }
    }
    const pos = frame % this.capacity;
    const dst = pos * TELEMETRY_BUFFER_LENGTH;
    const len = n * FLOATS_PER_SLOT;
    const frames = this.frames;
    for (let i = 0; i < len; i++) frames[dst + i] = source[i];
    this.frameNumber[pos] = frame;
    this.frameTimeMs[pos] = timeMs;
    this.slotCount[pos] = n;
    this.newest = frame;
  }

  /**
   * Restores frame `frame` into `target`: the recorded slots exactly, every
   * slot beyond them zeroed (unoccupied). Returns false, leaving `target`
   * untouched, if the frame is not held. Allocates nothing.
   */
  readInto(frame: number, target: Float32Array): boolean {
    if (!this.has(frame)) return false;
    const pos = frame % this.capacity;
    const src = pos * TELEMETRY_BUFFER_LENGTH;
    const len = this.slotCount[pos] * FLOATS_PER_SLOT;
    const frames = this.frames;
    for (let i = 0; i < len; i++) target[i] = frames[src + i];
    target.fill(0, len);
    return true;
  }
}
