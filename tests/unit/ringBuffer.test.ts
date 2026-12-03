import { describe, expect, it } from 'vitest';
import {
  FIELD_SLOT_FLAGS,
  FLOATS_PER_SLOT,
  SLOT_FLAG_OCCUPIED,
  TELEMETRY_BUFFER_LENGTH,
} from '../../src/engine/constants';
import { TelemetryRingBuffer, dvrFrameAt } from '../../src/engine/ringBuffer';

/** A telemetry buffer with `slots` occupied slots whose floats depend on `seed`. */
function telemetry(seed: number, slots: number): Float32Array {
  const buf = new Float32Array(TELEMETRY_BUFFER_LENGTH);
  for (let s = 0; s < slots; s++) {
    for (let f = 0; f < FIELD_SLOT_FLAGS; f++) buf[s * FLOATS_PER_SLOT + f] = Math.sin(seed * 31 + s * 7 + f) * 1000;
    buf[s * FLOATS_PER_SLOT + FIELD_SLOT_FLAGS] = SLOT_FLAG_OCCUPIED;
  }
  return buf;
}

function bytes(buf: Float32Array): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

describe('dvrFrameAt', () => {
  it('maps session time onto the 60 Hz grid without accumulation', () => {
    expect(dvrFrameAt(0)).toBe(0);
    expect(dvrFrameAt(16.67)).toBe(1);
    expect(dvrFrameAt(1000)).toBe(60);
    expect(dvrFrameAt(30_000)).toBe(1800);
  });
});

describe('TelemetryRingBuffer', () => {
  it('restores a frame byte for byte, every time', () => {
    const dvr = new TelemetryRingBuffer(8);
    const source = telemetry(1, 5);
    dvr.record(3, 50, source);
    const a = new Float32Array(TELEMETRY_BUFFER_LENGTH).fill(9);
    const b = new Float32Array(TELEMETRY_BUFFER_LENGTH);
    expect(dvr.readInto(3, a)).toBe(true);
    expect(dvr.readInto(3, b)).toBe(true);
    expect(bytes(a)).toEqual(bytes(source));
    expect(bytes(b)).toEqual(bytes(a));
    expect(dvr.timeOf(3)).toBe(50);
  });

  it('zeroes every slot beyond the highest occupied one on restore', () => {
    const dvr = new TelemetryRingBuffer(4);
    dvr.record(0, 0, telemetry(2, 2));
    const target = telemetry(3, 10);
    dvr.readInto(0, target);
    for (let i = 2 * FLOATS_PER_SLOT; i < TELEMETRY_BUFFER_LENGTH; i++) expect(target[i]).toBe(0);
  });

  it('shows skipped frames as gaps instead of inventing them', () => {
    const dvr = new TelemetryRingBuffer(16);
    dvr.record(1, 16, telemetry(1, 1));
    dvr.record(5, 83, telemetry(5, 1));
    expect(dvr.has(1)).toBe(true);
    expect(dvr.has(2)).toBe(false);
    expect(dvr.has(4)).toBe(false);
    expect(dvr.timeOf(3)).toBeNaN();
    const target = telemetry(7, 1);
    const before = bytes(target).slice();
    expect(dvr.readInto(3, target)).toBe(false);
    expect(bytes(target)).toEqual(before);
    expect(dvr.oldestFrame()).toBe(1);
    expect(dvr.newestFrame).toBe(5);
  });

  it('ignores a repeated or older frame number', () => {
    const dvr = new TelemetryRingBuffer(4);
    dvr.record(2, 33, telemetry(1, 1));
    dvr.record(2, 34, telemetry(2, 1));
    dvr.record(1, 16, telemetry(3, 1));
    const target = new Float32Array(TELEMETRY_BUFFER_LENGTH);
    dvr.readInto(2, target);
    expect(bytes(target)).toEqual(bytes(telemetry(1, 1)));
    expect(dvr.has(1)).toBe(false);
  });

  it('keeps the newest `capacity` frames when it wraps', () => {
    const dvr = new TelemetryRingBuffer(4);
    for (let f = 0; f < 10; f++) dvr.record(f, f * 16, telemetry(f, 3));
    expect(dvr.oldestFrame()).toBe(6);
    for (let f = 0; f < 6; f++) expect(dvr.has(f)).toBe(false);
    for (let f = 6; f < 10; f++) {
      const target = new Float32Array(TELEMETRY_BUFFER_LENGTH);
      expect(dvr.readInto(f, target)).toBe(true);
      expect(bytes(target)).toEqual(bytes(telemetry(f, 3)));
    }
    expect(new TelemetryRingBuffer(4).oldestFrame()).toBe(-1);
    expect(dvr.has(-1)).toBe(false);
  });
});
