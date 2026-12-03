import { describe, expect, it } from 'vitest';
import { EventLog, type LogEvent } from '../../src/engine/eventLog';

function joined(atMs: number, slot: number): LogEvent {
  return { type: 'ROBOT_JOINED', atMs, slot, robotId: `AMR-${slot}` };
}

describe('EventLog', () => {
  it('appends in time order and refuses an event from the past', () => {
    const log = new EventLog();
    expect(log.append(joined(10, 0))).toBe(0);
    expect(log.append(joined(10, 1))).toBe(1);
    expect(() => log.append(joined(9, 2))).toThrow(/precedes/);
    expect(log.length).toBe(2);
  });

  it('stores frozen copies, so a caller cannot rewrite history', () => {
    const log = new EventLog();
    const event = { type: 'ROBOT_JOINED', atMs: 1, slot: 0, robotId: 'AMR-001' } as const;
    log.append(event);
    const stored = log.at(0);
    expect(stored).toEqual(event);
    expect(stored).not.toBe(event);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(log.at(5)).toBeUndefined();
  });

  it('finds the first event at or after a time', () => {
    const log = new EventLog();
    for (const t of [0, 10, 10, 20, 30]) log.append(joined(t, t));
    expect(log.firstAtOrAfter(-1)).toBe(0);
    expect(log.firstAtOrAfter(10)).toBe(1);
    expect(log.firstAtOrAfter(11)).toBe(3);
    expect(log.firstAtOrAfter(31)).toBe(5);
  });

  it('notifies listeners until they unsubscribe', () => {
    const log = new EventLog();
    const seen: number[] = [];
    const off = log.subscribe((_, index) => seen.push(index));
    log.append(joined(0, 0));
    log.append(joined(1, 1));
    off();
    log.append(joined(2, 2));
    expect(seen).toEqual([0, 1]);
  });

  it('writes one JSON object per line', () => {
    const log = new EventLog();
    log.append(joined(0, 0));
    log.append({ type: 'CONNECTION_CHANGED', atMs: 5, connected: false });
    expect(log.toJsonLines()).toBe(
      '{"type":"ROBOT_JOINED","atMs":0,"slot":0,"robotId":"AMR-0"}\n{"type":"CONNECTION_CHANGED","atMs":5,"connected":false}\n',
    );
  });
});
