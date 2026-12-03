import type { CommandRejectReason, OperatorCommandType, RobotStateCode } from './types';

/**
 * Every discrete thing that happens in the console, in order.
 *
 * `atMs` is session milliseconds on the authoritative clock. Robot events
 * carry both the slot (what the renderer indexes) and the robot ID (what a
 * human reads, and what stays true after the slot is recycled).
 */
export type LogEvent =
  | { readonly type: 'ROBOT_JOINED'; readonly atMs: number; readonly slot: number; readonly robotId: string }
  | { readonly type: 'ROBOT_STALE'; readonly atMs: number; readonly slot: number; readonly robotId: string }
  | { readonly type: 'ROBOT_RESTORED'; readonly atMs: number; readonly slot: number; readonly robotId: string }
  | { readonly type: 'ROBOT_LEFT'; readonly atMs: number; readonly slot: number; readonly robotId: string }
  | {
      readonly type: 'STATE_CHANGED';
      readonly atMs: number;
      readonly slot: number;
      readonly robotId: string;
      readonly from: RobotStateCode;
      readonly to: RobotStateCode;
    }
  | { readonly type: 'FLEET_CAPACITY_EXCEEDED'; readonly atMs: number; readonly robotId: string }
  | { readonly type: 'TELEMETRY_OVERRUN'; readonly atMs: number; readonly lostSamples: number }
  | { readonly type: 'CONNECTION_CHANGED'; readonly atMs: number; readonly connected: boolean }
  | {
      readonly type: 'COMMAND_SENT';
      readonly atMs: number;
      readonly commandId: string;
      readonly command: OperatorCommandType;
    }
  | { readonly type: 'COMMAND_ACKNOWLEDGED'; readonly atMs: number; readonly commandId: string }
  | {
      readonly type: 'COMMAND_REJECTED';
      readonly atMs: number;
      readonly commandId: string;
      readonly reason: CommandRejectReason;
      readonly detail: string;
    }
  | { readonly type: 'COMMAND_LATE_ACK'; readonly atMs: number; readonly commandId: string };

export type LogEventType = LogEvent['type'];

export type LogListener = (event: LogEvent, index: number) => void;

/**
 * Append-only, time-ordered record of discrete events. The DVR draws its
 * event ticks from it, the agent rail and inspector react to it, and the
 * determinism test diffs it byte for byte.
 *
 * Holds discrete events only: joins, staleness, state changes, commands. It
 * is never written per frame, so it grows with what happens, not with time.
 */
export class EventLog {
  private readonly events: LogEvent[] = [];
  private readonly listeners = new Set<LogListener>();

  get length(): number {
    return this.events.length;
  }

  /**
   * Appends a frozen copy of the event and notifies listeners synchronously.
   * Events must arrive in non-decreasing `atMs` order; an out-of-order
   * append throws, because a log that lies about order cannot be replayed.
   */
  append(event: LogEvent): number {
    const last = this.events[this.events.length - 1];
    if (last !== undefined && event.atMs < last.atMs) {
      throw new Error(
        `EventLog: ${event.type} at ${event.atMs} ms precedes ${last.type} at ${last.atMs} ms`,
      );
    }
    const frozen = Object.freeze({ ...event });
    const index = this.events.push(frozen) - 1;
    for (const listener of this.listeners) listener(frozen, index);
    return index;
  }

  /** The event at `index`, or undefined when out of range. */
  at(index: number): LogEvent | undefined {
    return this.events[index];
  }

  /** Index of the first event with `atMs >= t`, or `length` if none. Binary search. */
  firstAtOrAfter(t: number): number {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.events[mid].atMs < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Registers a listener for future appends. Returns an unsubscribe function. */
  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * One JSON object per line, keys in a fixed order per event type. Two
   * runs of the same scenario produce identical strings.
   */
  toJsonLines(): string {
    let out = '';
    for (const event of this.events) out += JSON.stringify(event) + '\n';
    return out;
  }
}
