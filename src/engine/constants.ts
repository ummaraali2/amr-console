/**
 * Engine constants. Every number the telemetry path depends on is named here.
 *
 * Field offsets are individual module-level `const` numbers rather than an
 * object or enum so that hot-path reads (`buf[base + FIELD_X]`) compile to a
 * constant index with no property lookup.
 */

// ─── Buffer geometry ────────────────────────────────────────────────────────

/**
 * Maximum robots the console can track at once. A capacity, not a count:
 * the fleet may be any size up to this, and slots are recycled as robots
 * leave. Every per-slot buffer is allocated once at this size at startup.
 */
export const MAX_SLOTS = 512;

/** Floats per slot in the telemetry buffer. See the FIELD_* offsets. */
export const FLOATS_PER_SLOT = 12;

/** Length of the one telemetry `Float32Array`: MAX_SLOTS × FLOATS_PER_SLOT. */
export const TELEMETRY_BUFFER_LENGTH = MAX_SLOTS * FLOATS_PER_SLOT;

// ─── Field offsets within a slot ────────────────────────────────────────────
// Read a field as `buf[slot * FLOATS_PER_SLOT + FIELD_*]`.

/** Position x, metres, warehouse frame. */
export const FIELD_X = 0;
/** Position z, metres, warehouse frame. The floor plane is x/z; y is up. */
export const FIELD_Z = 1;
/**
 * Heading, radians, in (-π, π]. Zero faces +x; positive is counter-clockwise
 * seen from above, turning +x toward −z. This is three.js `rotation.y`, so the
 * renderer applies it without conversion.
 */
export const FIELD_YAW = 2;
/** Velocity x component, metres/second, warehouse frame. */
export const FIELD_VX = 3;
/**
 * Velocity z component, metres/second, warehouse frame.
 * Velocity is a vector because omnidirectional AMRs can move in a direction
 * other than their heading; deriving direction from yaw would be wrong.
 */
export const FIELD_VZ = 4;
/** State of charge, 0.0 to 1.0. */
export const FIELD_BATTERY = 5;
/** Drive motor current, amperes. A locked wheel shows here first. */
export const FIELD_MOTOR_AMPS = 6;
/** A RobotStateCode value, stored as a float. Small integers are exact in float32. */
export const FIELD_STATE_CODE = 7;
/** Currently assigned path id, or PATH_ID_NONE. */
export const FIELD_PATH_ID = 8;
/**
 * Source timestamp of the newest applied sample, in session milliseconds on
 * the authoritative clock (see SESSION_TIME_EXACT_LIMIT_MS).
 */
export const FIELD_SRC_TIME_MS = 9;
/**
 * Arrival timestamp of the newest applied sample, in session milliseconds on
 * the authoritative clock. Staleness is measured from this field.
 */
export const FIELD_LAST_SEEN_MS = 10;
/** Bit field: SLOT_FLAG_OCCUPIED | SLOT_FLAG_STALE | SLOT_FLAG_SELECTED. */
export const FIELD_SLOT_FLAGS = 11;

// ─── Slot flags (FIELD_SLOT_FLAGS) ──────────────────────────────────────────

/** Bit 0. The slot holds a robot. Unoccupied slots render at zero scale. Owned by the source. */
export const SLOT_FLAG_OCCUPIED = 1;
/** Bit 1. The robot's last message is older than STALE_THRESHOLD_MS. Owned by the source. */
export const SLOT_FLAG_STALE = 2;
/**
 * Bit 2. The operator is inspecting this robot. Owned by the caller of
 * `TelemetrySource.readInto`, which preserves it.
 */
export const SLOT_FLAG_SELECTED = 4;
/** The flag bits a source writes. Every other bit belongs to the caller. */
export const SOURCE_OWNED_FLAGS = SLOT_FLAG_OCCUPIED | SLOT_FLAG_STALE;

/** Value of FIELD_PATH_ID when a robot has no assigned path. */
export const PATH_ID_NONE = -1;

// ─── Time ───────────────────────────────────────────────────────────────────

/**
 * Timestamps in the float32 buffer are session milliseconds: milliseconds
 * since the authoritative clock's epoch, which a source sets when it starts.
 * float32 represents every integer exactly up to 2^24, so timestamps stay
 * exact to the millisecond for the first ~4 h 39 min of a session. After that
 * they are quantized to 2 ms (to ~9 h 19 min), then 4 ms. Staleness and
 * display tolerate that. Interpolation does not, so the interpolator keeps
 * its own float64 timestamps and never reads time back from this buffer.
 * Unix epoch milliseconds must never be stored here: at that magnitude
 * float32 resolution is about 131 seconds.
 */
export const SESSION_TIME_EXACT_LIMIT_MS = 16_777_216;

/**
 * A robot whose newest message arrived longer ago than this renders as
 * UNKNOWN: desaturated chassis, beacon off, last pose at 40% opacity. Its
 * true position is not known and the console must not imply that it is.
 */
export const STALE_THRESHOLD_MS = 2000;

/**
 * How long a robot that has stopped reporting keeps its slot before the slot
 * is recycled. Throughout this window it renders as UNKNOWN, so the operator
 * sees that a unit went dark rather than watching it vanish.
 */
export const SLOT_GRACE_PERIOD_MS = 10_000;

/**
 * The render clock runs this far behind the authoritative clock, so that at
 * 10 Hz publish there is almost always a newer sample to interpolate toward.
 * Must exceed one publish interval plus typical network jitter.
 */
export const RENDER_DELAY_MS = 120;

/** An operator command with no fleet-manager acknowledgement after this is REJECTED. */
export const COMMAND_TIMEOUT_MS = 3000;

/**
 * Number of (arrival − source) samples in the clock-offset rolling median.
 * At 1,280 samples/s this is a 0.2 s window. Large enough that ±25 ms of
 * jitter moves the median by about 1 ms (standard error), small enough to
 * follow a clock step within a fraction of a second.
 */
export const CLOCK_SYNC_WINDOW = 256;

/**
 * Samples kept per slot for interpolation. Two are not enough: with a 100 ms
 * publish interval and RENDER_DELAY_MS = 120, the render time falls before
 * the older of the two newest samples for the first ~20 ms after each
 * arrival. Four covers that, plus one late or lost sample.
 */
export const INTERPOLATION_HISTORY = 4;

// ─── Simulation ─────────────────────────────────────────────────────────────

/**
 * Simulation step rate. The worker advances in whole frames; simulated time
 * is always `frame * 1000 / SIM_TICK_HZ`, computed from an integer frame
 * counter and never accumulated, so two runs agree bit for bit.
 */
export const SIM_TICK_HZ = 60;

/**
 * Pose publish rate of SimSource, matching a real AMR (5–20 Hz) rather than
 * the display, so the interpolation path is exercised from day one.
 */
export const SIM_PUBLISH_HZ = 10;

/** Simulation ticks per published sample: SIM_TICK_HZ / SIM_PUBLISH_HZ. */
export const SIM_TICKS_PER_PUBLISH = SIM_TICK_HZ / SIM_PUBLISH_HZ;

/** Robots in the scripted incident scenario. */
export const INCIDENT_FLEET_SIZE = 128;

/** Seed of the incident scenario. Same seed, same run, bit for bit. */
export const INCIDENT_SEED = 74;

/**
 * Capacity of the worker-to-main sample ring, in samples. A power of two so
 * a wrapping 32-bit write counter maps onto it cleanly. At 1,280 samples/s
 * this holds 12.8 s, enough to ride out a throttled background tab.
 */
export const SAMPLE_RING_CAPACITY = 16_384;

// ─── Warehouse geometry ─────────────────────────────────────────────────────

/** Pick aisles run along z. Narrow, one-way, alternating direction. */
export const AISLE_COUNT = 8;
/**
 * Cross-aisles run along x. They are the main travel routes, with two
 * one-way lanes each, one in each direction.
 */
export const CROSS_AISLE_COUNT = 4;
/**
 * Centre-to-centre distance between adjacent aisles, metres. Together with
 * CROSS_AISLE_SPACING_M this sizes the floor (63 m × 73.5 m, 680 cells) so
 * 128 robots flow: measured over ten seeds, mean speed 1.06 m/s against a
 * 1.5 m/s limit, and no robot waits longer than ~17 s. On a 6 m × 18 m floor
 * the same fleet crawled at 0.6 m/s.
 */
export const AISLE_SPACING_M = 9;
/** Centre-to-centre distance between adjacent cross-aisles, metres. */
export const CROSS_AISLE_SPACING_M = 24;
/**
 * Length of one traffic cell, metres. A cell holds at most one robot. Every
 * hop between neighbouring cell centres, including through an intersection,
 * is exactly this long.
 */
export const CELL_LENGTH_M = 1.5;

// ─── Robot kinematics ───────────────────────────────────────────────────────

/** Chassis length, metres. Centres closer than this are a collision. */
export const ROBOT_LENGTH_M = 1.0;
/** Chassis width, metres. */
export const ROBOT_WIDTH_M = 0.7;
/** Top speed, metres/second. */
export const MAX_SPEED_MPS = 1.5;
/** Acceleration and braking limit, metres/second². */
export const MAX_ACCEL_MPS2 = 1.5;
/** Turn-rate limit, radians/second. Omnidirectional: the chassis turns while it drives. */
export const MAX_YAW_RATE_RADPS = 2.5;

// ─── DVR ────────────────────────────────────────────────────────────────────

/** Recording rate of the DVR ring buffer. */
export const DVR_FRAME_HZ = 60;

/** Frames held in the DVR ring buffer: 30 seconds at DVR_FRAME_HZ. */
export const DVR_FRAME_CAPACITY = 1800;

// ─── Rendering ──────────────────────────────────────────────────────────────

/** Upper bound on devicePixelRatio. A DPR-3 4K display otherwise eats the frame budget. */
export const MAX_DEVICE_PIXEL_RATIO = 2;

/** Total scene draw calls allowed per frame, as reported by renderer.info.render.calls. */
export const DRAW_CALL_BUDGET = 20;
