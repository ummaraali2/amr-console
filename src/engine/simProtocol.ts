import type { OperatorCommand, RobotMetadata } from './types';

/**
 * The contract between SimSource (main thread) and the simulation worker.
 *
 * Two channels:
 * - Telemetry samples go through a SharedArrayBuffer ring (SampleRing): the
 *   worker writes, the main thread reads, nothing is copied or allocated
 *   per sample.
 * - Everything discrete (roster changes, command acknowledgements, "new
 *   samples are ready") goes through postMessage, typed below.
 *
 * postMessage preserves order, so a robot's ROSTER message always arrives
 * before the SAMPLES notification that follows its first sample.
 */

// ─── Sample ring ────────────────────────────────────────────────────────────

/** Float64 fields per sample in the ring. */
export const SAMPLE_FIELDS = 12;
/** Robot serial: the sim's stable numeric id for one robot, never reused. */
export const S_SERIAL = 0;
/** Publish time on the fleet clock, ms. Not comparable to browser time. */
export const S_SRC_TIME = 1;
/** Publish time on the shared wall clock (performance.timeOrigin + now()), ms. Used only to measure transit delay. */
export const S_WALL_TIME = 2;
export const S_X = 3;
export const S_Z = 4;
export const S_YAW = 5;
export const S_VX = 6;
export const S_VZ = 7;
export const S_BATTERY = 8;
export const S_MOTOR_AMPS = 9;
export const S_STATE_CODE = 10;
export const S_PATH_ID = 11;

/**
 * Single-producer, single-consumer ring of samples.
 *
 * `header[0]` counts samples ever written, as a wrapping int32. The writer
 * fills an entry, then publishes it with `Atomics.store` on the counter; the
 * reader `Atomics.load`s the counter before reading entries, so it never
 * sees a half-written sample it was told is complete. If the reader falls
 * more than a ring behind, the oldest samples are lost and counted, not
 * misread.
 */
export interface SampleRingBuffers {
  /** Backing store of the write counter; shared between threads. */
  readonly header: Int32Array;
  readonly data: Float64Array;
  readonly capacity: number;
}

/**
 * Allocates a ring. `shared` selects a SharedArrayBuffer (worker transport)
 * or a plain ArrayBuffer (same-thread use, e.g. tests).
 */
export function createSampleRing(capacity: number, shared: boolean): SampleRingBuffers {
  if (capacity <= 0 || (capacity & (capacity - 1)) !== 0) {
    throw new Error(`SampleRing capacity must be a power of two, got ${capacity}`);
  }
  const Buffer = shared ? SharedArrayBuffer : ArrayBuffer;
  return {
    header: new Int32Array(new Buffer(Int32Array.BYTES_PER_ELEMENT)),
    data: new Float64Array(new Buffer(capacity * SAMPLE_FIELDS * Float64Array.BYTES_PER_ELEMENT)),
    capacity,
  };
}

/** Rebuilds ring views around buffers received from another thread. */
export function attachSampleRing(header: Int32Array, data: Float64Array): SampleRingBuffers {
  return { header, data, capacity: data.length / SAMPLE_FIELDS };
}

/** Worker side. One writer per ring. */
export class SampleRingWriter {
  private count = 0;
  private readonly mask: number;
  private readonly ring: SampleRingBuffers;

  constructor(ring: SampleRingBuffers) {
    this.ring = ring;
    this.mask = ring.capacity - 1;
  }

  /** Offset in `data` of the entry to fill next. Fill all SAMPLE_FIELDS, then `commit()`. */
  claim(): number {
    return (this.count & this.mask) * SAMPLE_FIELDS;
  }

  /** Publishes the claimed entry to the reader. */
  commit(): void {
    this.count = (this.count + 1) | 0;
    Atomics.store(this.ring.header, 0, this.count);
  }

  get data(): Float64Array {
    return this.ring.data;
  }
}

/** Main-thread side. One reader per ring. */
export class SampleRingReader {
  private read = 0;
  private available = 0;
  private readonly mask: number;
  /** Samples overwritten before they were read, cumulative. */
  lost = 0;
  /** Offset in `data` of the current entry after `next()` returns true. */
  offset = 0;
  private readonly ring: SampleRingBuffers;

  constructor(ring: SampleRingBuffers) {
    this.ring = ring;
    this.mask = ring.capacity - 1;
  }

  get data(): Float64Array {
    return this.ring.data;
  }

  /**
   * Snapshots the write counter. Call once per drain, then `next()` until it
   * returns false. Samples published after the snapshot wait for the next drain.
   */
  begin(): void {
    const written = Atomics.load(this.ring.header, 0);
    let behind = (written - this.read) | 0;
    if (behind > this.ring.capacity) {
      const skipped = behind - this.ring.capacity;
      this.lost += skipped;
      this.read = (this.read + skipped) | 0;
      behind = this.ring.capacity;
    }
    this.available = behind;
  }

  /**
   * Advances to the next sample. Returns false when the snapshot is drained.
   * The entry at `offset` stays valid until `valid()` is checked: a writer
   * more than a ring ahead may overwrite it while it is being read.
   */
  next(): boolean {
    if (this.available === 0) return false;
    this.offset = (this.read & this.mask) * SAMPLE_FIELDS;
    this.read = (this.read + 1) | 0;
    this.available--;
    return true;
  }

  /**
   * True if the entry just read cannot have been overwritten meanwhile.
   * Call after copying its fields out; discard the copy if false.
   */
  valid(): boolean {
    const written = Atomics.load(this.ring.header, 0);
    // The writer may be filling entry `written`, which reuses the slot of
    // entry `written − capacity`. The entry just read is `read − 1`.
    return ((written - (this.read - 1)) | 0) < this.ring.capacity;
  }
}

// ─── Messages ───────────────────────────────────────────────────────────────

/** A robot entering the sim's roster. Metadata travels once, here; samples carry only the serial. */
export interface RosterEntry {
  readonly serial: number;
  readonly metadata: RobotMetadata;
}

export type MainToWorker =
  | {
      readonly type: 'INIT';
      readonly seed: number;
      readonly fleetSize: number;
      readonly ringHeader: Int32Array;
      readonly ringData: Float64Array;
    }
  | { readonly type: 'COMMAND'; readonly command: OperatorCommand }
  | { readonly type: 'STOP' };

export type WorkerToMain =
  | { readonly type: 'ROSTER'; readonly joined: readonly RosterEntry[] }
  | { readonly type: 'SAMPLES' }
  | {
      readonly type: 'ACK';
      readonly commandId: string;
      readonly accepted: boolean;
      /** Fleet-manager explanation when not accepted; empty otherwise. */
      readonly detail: string;
    }
  | { readonly type: 'FAULT'; readonly message: string };

/**
 * How SimSource reaches a simulation. In the browser this is a Worker plus
 * the shared ring; in tests, the same SimCore stepped on the calling thread.
 * SimSource cannot tell the difference, which is the point.
 */
export interface SimLink {
  /** The ring samples arrive through. Valid after `open`. */
  readonly ring: SampleRingBuffers;
  /** Starts the simulation and routes its messages to `onMessage`. */
  open(seed: number, fleetSize: number, onMessage: (message: WorkerToMain) => void): void;
  /** Sends a command to the simulated fleet manager. */
  send(command: OperatorCommand): void;
  /** Stops the simulation. No messages are delivered after this returns. */
  close(): void;
}
