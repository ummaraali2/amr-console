import type { CommandAck, OperatorCommand, RobotMetadata } from './types';

/**
 * The one door telemetry comes through.
 *
 * The renderer, DVR, inspector, agent rail and header depend on this
 * interface and nothing else. `SimSource` (deterministic, scripted) and
 * `LiveSource` (WebSocket to a fleet manager) implement it. Pointing the
 * console at a real fleet means supplying another implementation; no
 * rendering or UI code changes. ESLint rejects any import of a concrete
 * source outside `src/engine/`.
 *
 * Discrete events: a source is constructed with the console's EventLog and
 * appends to it whenever a robot joins, goes stale, recovers or leaves, the
 * connection changes, or a command is sent and settled. The log is the one
 * channel through which telemetry may cause a React render; continuous
 * values never do. Appends happen outside `readInto`.
 *
 * Clocks: an implementation owns the conversion from robot clocks to one
 * authoritative clock (see clockSync). Every timestamp that leaves a source,
 * whether in the buffer, an event or an acknowledgement, is in session
 * milliseconds on that clock. Nothing outside a source subtracts a robot
 * timestamp from a browser timestamp.
 */
export interface TelemetrySource {
  /**
   * Begins producing telemetry: spawns the simulation worker or opens the
   * socket. Idempotent. Reconnection after a dropped connection is the
   * source's job and needs no further call.
   */
  start(): void;

  /**
   * Stops producing telemetry and releases workers, sockets and timers.
   * Idempotent. After stop(), `readInto` keeps writing the last known state,
   * and every robot goes stale on the normal threshold, so the console
   * degrades to an honest UNKNOWN rather than freezing on stale-as-live poses.
   * Commands still in flight resolve REJECTED with reason DISCONNECTED.
   */
  stop(): void;

  /**
   * Writes the current interpolated state of every slot into `target`, using
   * the layout in constants.ts (FLOATS_PER_SLOT floats per slot, FIELD_*
   * offsets).
   *
   * Called once per animation frame: allocates nothing, appends no events,
   * calls no listeners.
   *
   * - `target.length` must be TELEMETRY_BUFFER_LENGTH.
   * - `nowMs` is the render clock: `performance.now()` or a rAF timestamp
   *   (same time origin). The source maps it onto the authoritative clock
   *   and renders at `now − RENDER_DELAY_MS`.
   * - Poses are interpolated between the two samples that bracket the render
   *   time, with yaw on the shortest angular path. Without a newer sample to
   *   interpolate toward, the pose holds at the newest sample; it is never
   *   extrapolated.
   * - SLOT_FLAG_STALE is set when `now − lastSeen > STALE_THRESHOLD_MS`.
   * - SLOT_FLAG_OCCUPIED is set only for slots with at least one pose. Other
   *   slots get it clear; their remaining fields are undefined and must not
   *   be read.
   * - Bits outside SOURCE_OWNED_FLAGS (e.g. SLOT_FLAG_SELECTED) are preserved
   *   from what `target` already holds.
   */
  readInto(target: Float32Array, nowMs: number): void;

  /**
   * Link and fleet health. Returns the same object on every call, updated in
   * place, so per-frame readers allocate nothing. Read the fields you need
   * immediately; do not keep the object and expect it to hold old values.
   */
  getStats(): Readonly<SourceStats>;

  /**
   * Durable metadata for the robot in `slot`, or `undefined` if the slot is
   * unoccupied. For selection and inspection only, never per frame. The
   * returned object is frozen.
   */
  getRobotMetadata(slot: number): RobotMetadata | undefined;

  /**
   * Sends an operator command to the fleet manager.
   *
   * The returned promise always resolves and never rejects:
   * - ACKNOWLEDGED when the fleet manager confirms it;
   * - REJECTED with reason REFUSED, TIMEOUT (no answer within
   *   COMMAND_TIMEOUT_MS) or DISCONNECTED.
   * The caller shows SENT until it settles and shows approval only on
   * ACKNOWLEDGED. The source logs COMMAND_SENT and the outcome. An
   * acknowledgement that arrives after the timeout is logged as
   * COMMAND_LATE_ACK: the fleet manager acted on a command the operator was
   * told had failed, and the console must say so.
   */
  sendCommand(cmd: OperatorCommand): Promise<CommandAck>;
}

/** Link and fleet health, as shown in the command header. */
export interface SourceStats {
  /** True while the source has a live link to its producer (worker or fleet manager). */
  connected: boolean;
  /** Telemetry messages applied per second, over a trailing one-second window. */
  messagesPerSecond: number;
  /**
   * Mean one-way delay from source time to arrival time, milliseconds, over a
   * trailing window. How it is separated from clock offset is clockSync's
   * concern; one-way timestamps alone cannot tell the two apart.
   */
  meanLatencyMs: number;
  /** Cumulative messages discarded for arriving out of source-time order. */
  droppedMessages: number;
  /** Occupied slots that are not stale. */
  liveRobotCount: number;
  /** Occupied slots that are stale. */
  staleRobotCount: number;
}
