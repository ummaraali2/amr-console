import { CLOCK_SYNC_WINDOW } from './constants';

/**
 * Median of the last `window` values, updated in O(window) per sample with
 * no allocation: a chronological ring for eviction order plus a sorted copy
 * for the median.
 */
export class RollingMedian {
  private readonly ring: Float64Array;
  private readonly sorted: Float64Array;
  private size = 0;
  private next = 0;
  readonly window: number;

  constructor(window: number) {
    this.window = window;
    this.ring = new Float64Array(window);
    this.sorted = new Float64Array(window);
  }

  get count(): number {
    return this.size;
  }

  add(value: number): void {
    if (this.size === this.window) {
      this.removeSorted(this.ring[this.next]);
      this.size--;
    }
    this.insertSorted(value);
    this.size++;
    this.ring[this.next] = value;
    this.next = (this.next + 1) % this.window;
  }

  /** NaN when empty. */
  median(): number {
    const n = this.size;
    if (n === 0) return NaN;
    const mid = n >>> 1;
    return n % 2 === 1
      ? this.sorted[mid]
      : (this.sorted[mid - 1] + this.sorted[mid]) / 2;
  }

  clear(): void {
    this.size = 0;
    this.next = 0;
  }

  private insertSorted(value: number): void {
    const s = this.sorted;
    let i = this.size;
    while (i > 0 && s[i - 1] > value) {
      s[i] = s[i - 1];
      i--;
    }
    s[i] = value;
  }

  private removeSorted(value: number): void {
    const s = this.sorted;
    let lo = 0;
    let hi = this.size - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (s[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.size - 1; i++) s[i] = s[i + 1];
  }
}

/**
 * Maps a source's clock onto the console's authoritative clock.
 *
 * The authoritative clock is session milliseconds: the browser's monotonic
 * clock, zeroed when the source starts. A source timestamp converts as
 * `authoritative = source + offsetMs`.
 *
 * Two kinds of evidence:
 *
 * - One-way samples, (arrival − source) per telemetry message. Their rolling
 *   median is offset plus typical transit delay; one-way timestamps alone
 *   cannot separate the two. Converted times are therefore "when this would
 *   typically have arrived", which is exactly what render-delay
 *   interpolation needs.
 * - Round-trip samples, NTP-style (client send, server receive, server
 *   send, client receive). These separate offset from delay. When present,
 *   their median becomes the offset, and one-way samples then measure delay.
 *
 * Every timestamp crossing from a source clock to the browser goes through
 * here. Nothing outside a source subtracts one clock's time from another's.
 */
export class ClockSync {
  private readonly oneWay: RollingMedian;
  private readonly roundTrip: RollingMedian;

  constructor(window: number = CLOCK_SYNC_WINDOW) {
    this.oneWay = new RollingMedian(window);
    this.roundTrip = new RollingMedian(window);
  }

  /** Records one message: its source timestamp and its arrival on the authoritative clock. */
  addOneWay(sourceMs: number, arrivalMs: number): void {
    this.oneWay.add(arrivalMs - sourceMs);
  }

  /**
   * Records one round trip. `clientSendMs` and `clientReceiveMs` are on the
   * authoritative clock; `serverReceiveMs` and `serverSendMs` on the source's.
   */
  addRoundTrip(clientSendMs: number, serverReceiveMs: number, serverSendMs: number, clientReceiveMs: number): void {
    this.roundTrip.add((clientSendMs - serverReceiveMs + (clientReceiveMs - serverSendMs)) / 2);
  }

  /** authoritative − source, ms. NaN before the first sample. */
  get offsetMs(): number {
    return this.roundTrip.count > 0 ? this.roundTrip.median() : this.oneWay.median();
  }

  /**
   * Typical one-way transit delay, ms: known only once round trips have
   * separated it from the offset. NaN otherwise.
   */
  get transitDelayMs(): number {
    if (this.roundTrip.count === 0 || this.oneWay.count === 0) return NaN;
    return this.oneWay.median() - this.roundTrip.median();
  }

  get sampleCount(): number {
    return this.oneWay.count;
  }

  toAuthoritative(sourceMs: number): number {
    return sourceMs + this.offsetMs;
  }

  /** Forgets all samples, e.g. after a reconnect to a fleet manager whose clock may have changed. */
  reset(): void {
    this.oneWay.clear();
    this.roundTrip.clear();
  }
}
