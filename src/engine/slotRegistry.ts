import { MAX_SLOTS, SLOT_GRACE_PERIOD_MS } from './constants';
import type { RobotMetadata } from './types';

/** Returned by `acquire` when every slot is in use. */
export const NO_SLOT = -1;

/**
 * Robot identity to slot index, and slot liveness.
 *
 * A slot is the robot's index into every flat buffer. The registry hands
 * out the lowest free slot, so the same arrivals always produce the same
 * assignment, and keeps a slot reserved for SLOT_GRACE_PERIOD_MS after its
 * robot's last message, during which it renders as UNKNOWN. Only then is it
 * free for another robot.
 *
 * Joining and leaving allocate (a map entry, a metadata object); they are
 * discrete events. `touch` and the per-frame reads allocate nothing.
 */
export class SlotRegistry {
  private readonly bySlot: (RobotMetadata | undefined)[] = new Array<RobotMetadata | undefined>(MAX_SLOTS).fill(undefined);
  private readonly byId = new Map<string, number>();
  /** 1 while a slot belongs to a robot, including its grace period. */
  readonly occupied = new Uint8Array(MAX_SLOTS);
  /** Arrival time of each slot's newest message, authoritative session ms. */
  readonly lastSeenMs = new Float64Array(MAX_SLOTS);
  private occupiedCount = 0;

  get size(): number {
    return this.occupiedCount;
  }

  /** Slots free for new robots. */
  get freeCount(): number {
    return MAX_SLOTS - this.occupiedCount;
  }

  /**
   * Gives `metadata.robotId` a slot, or returns its existing one. Returns
   * NO_SLOT when all MAX_SLOTS are taken. The caller must reset every
   * per-slot buffer for a newly assigned slot before writing to it.
   */
  acquire(metadata: RobotMetadata, nowMs: number): number {
    const existing = this.byId.get(metadata.robotId);
    if (existing !== undefined) {
      this.lastSeenMs[existing] = nowMs;
      return existing;
    }
    const slot = this.occupied.indexOf(0);
    if (slot === -1) return NO_SLOT;
    this.occupied[slot] = 1;
    this.lastSeenMs[slot] = nowMs;
    this.bySlot[slot] = Object.isFrozen(metadata) ? metadata : Object.freeze({ ...metadata });
    this.byId.set(metadata.robotId, slot);
    this.occupiedCount++;
    return slot;
  }

  /** Records a message from the robot in `slot`. Allocates nothing. */
  touch(slot: number, nowMs: number): void {
    if (nowMs > this.lastSeenMs[slot]) this.lastSeenMs[slot] = nowMs;
  }

  /** Frees `slot`. Its next owner starts from nothing. */
  release(slot: number): void {
    const meta = this.bySlot[slot];
    if (meta === undefined) return;
    this.byId.delete(meta.robotId);
    this.bySlot[slot] = undefined;
    this.occupied[slot] = 0;
    this.lastSeenMs[slot] = 0;
    this.occupiedCount--;
  }

  /** True once `slot` has been silent longer than the grace period. */
  expired(slot: number, nowMs: number): boolean {
    return this.occupied[slot] === 1 && nowMs - this.lastSeenMs[slot] > SLOT_GRACE_PERIOD_MS;
  }

  slotOf(robotId: string): number {
    return this.byId.get(robotId) ?? NO_SLOT;
  }

  metadata(slot: number): RobotMetadata | undefined {
    return this.bySlot[slot];
  }
}
