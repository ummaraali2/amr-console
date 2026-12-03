/**
 * Design tokens. The single source for every color, size and font in the
 * console. `src/index.css` mirrors these into Tailwind's theme under
 * `--color-<kebab-key>`, `--text-<key>` and `--spacing-<kebab-key>`;
 * tests/unit/tokens.test.ts fails if the two drift.
 *
 * Each semantic color means exactly one thing. If cyan appears on a border
 * and on a beacon, it has stopped meaning NOMINAL and become decoration.
 */

export const color = {
  // Surfaces. Depth comes from layering these, never from shadows.
  /** Obsidian canvas behind everything. */
  base: '#090A0F',
  /** Panels and rails. */
  surface: '#0F1117',
  /** Raised elements: the HITL card, modals. */
  elevated: '#161B22',
  /** Structural lines on the warehouse floor. */
  grid: '#161922',
  /** 1px panel borders. */
  rule: 'rgba(255,255,255,0.08)',

  // Semantics. One meaning each.
  /** NOMINAL: a robot operating normally. */
  nominal: '#00F0FF',
  /** REROUTING: a robot on a replanned path; anything awaiting a safety decision. */
  rerouting: '#FFB020',
  /** FAULT: a robot that has stopped and cannot recover alone. */
  fault: '#FF3B30',
  /** APPROVED: an operator decision acknowledged by the fleet manager. Never optimistic. */
  approved: '#00E676',
  /** TOW: a robot under tow or recovery. */
  tow: '#A855F7',
  /** UNKNOWN: a stale robot whose true position is not known. */
  unknown: '#4B5563',

  // Text.
  textHi: '#E8ECF2',
  textMid: '#9BA3AE',
  textLow: '#6B7280',
} as const;

export type ColorToken = keyof typeof color;

/** Base spacing unit, px. Tailwind's `p-1`, `gap-2` etc. are multiples of this. */
export const spacingUnitPx = 4;

/** Fixed shell dimensions, px. */
export const layout = {
  /** Command header height. */
  header: 48,
  /** Agent stream rail and unit inspector width. */
  rail: 320,
  /** DVR scrubber height. */
  dvr: 72,
  /** HITL approval card width. */
  hitl: 440,
} as const;

/** Type scale, px. Dense control-room sizes; nothing above `display`. */
export const typeScale = {
  /** Zone captions, units beside a metric. */
  caption: { size: 10, lineHeight: 14 },
  /** Field labels, agent names. */
  label: { size: 11, lineHeight: 16 },
  /** Prose, agent log lines, metric values. */
  body: { size: 13, lineHeight: 20 },
  /** Panel titles. */
  heading: { size: 15, lineHeight: 20 },
  /** The incident timer. */
  display: { size: 20, lineHeight: 24 },
} as const;

export const font = {
  /** Labels and prose. */
  sans: "'Inter Variable', ui-sans-serif, system-ui, sans-serif",
  /** Every number, coordinate, latency, identifier and agent log line. */
  mono: "'JetBrains Mono Variable', ui-monospace, 'SF Mono', Menlo, monospace",
} as const;
