/**
 * Shared engine types. Enums are `as const` objects plus a union type:
 * the values are plain numbers or strings at runtime, so a state code can be
 * stored in the float32 buffer and compared without a lookup.
 */

// ─── Robot state ────────────────────────────────────────────────────────────

/**
 * What a robot reports about itself, stored in FIELD_STATE_CODE.
 *
 * Each code maps to exactly one semantic color. UNKNOWN is deliberately not a
 * state code: a robot cannot report that its own data is stale. UNKNOWN is a
 * rendered state derived from SLOT_FLAG_STALE and overrides the state code.
 */
export const RobotStateCode = {
  /** Operating normally on its assigned path. Renders nominal (cyan). */
  NOMINAL: 0,
  /** Following a replanned path around an obstruction. Renders rerouting (amber). */
  REROUTING: 1,
  /** Stopped by a fault it cannot clear on its own. Renders fault (crimson). */
  FAULT: 2,
  /** Under tow or being recovered by another unit. Renders tow (violet). */
  TOW: 3,
} as const;
export type RobotStateCode = (typeof RobotStateCode)[keyof typeof RobotStateCode];

/** Number of RobotStateCode values. Codes are dense: 0 to ROBOT_STATE_CODE_COUNT − 1. */
export const ROBOT_STATE_CODE_COUNT = 4;

/**
 * Durable facts about a robot that do not change while it is on the floor.
 * Held in a frozen array parallel to the slots and read only when the
 * operator selects a unit, never per frame.
 */
export interface RobotMetadata {
  /** Fleet-wide identifier, e.g. "AMR-074". */
  readonly robotId: string;
  /** Hardware model designation. */
  readonly model: string;
  /** Maintenance or charging bay the unit is assigned to. */
  readonly assignedBay: string;
  /** Firmware version string as reported by the unit. */
  readonly firmwareVersion: string;
}

// ─── Telemetry ──────────────────────────────────────────────────────────────

/**
 * One telemetry sample from one robot: the logical schema shared by the sim,
 * the mock fleet manager and the wire codec.
 *
 * This is a schema, not a runtime carrier. The live decode path writes wire
 * bytes straight into flat buffers and never materializes one of these per
 * message; at 1,280 messages per second that would be a steady GC load.
 */
export interface TelemetryMessage {
  /** Fleet-wide identifier, e.g. "AMR-074". */
  readonly robotId: string;
  /** Publish time on the robot's own clock, milliseconds. Not comparable to browser time. */
  readonly srcTimeMs: number;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly vx: number;
  readonly vz: number;
  readonly battery: number;
  readonly motorAmps: number;
  readonly stateCode: RobotStateCode;
  readonly pathId: number;
}

// ─── Operator commands ──────────────────────────────────────────────────────

/**
 * An instruction from the operator to the fleet manager.
 * `commandId` is unique per issued command and correlates the acknowledgement.
 */
export type OperatorCommand =
  | {
      readonly type: 'APPROVE_PATH';
      readonly commandId: string;
      /** The incident this decision resolves. */
      readonly incidentId: string;
      /** The bypass path the operator approves. */
      readonly pathId: number;
    }
  | {
      readonly type: 'REJECT_PATH';
      readonly commandId: string;
      readonly incidentId: string;
      readonly pathId: number;
    };

export type OperatorCommandType = OperatorCommand['type'];

/**
 * Lifecycle of an operator command as the UI shows it. Approval is shown only
 * in ACKNOWLEDGED. There is no optimistic state: SENT means "the fleet
 * manager has not answered", and it renders as pending, never as success.
 */
export const CommandState = {
  IDLE: 'IDLE',
  SENT: 'SENT',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  REJECTED: 'REJECTED',
} as const;
export type CommandState = (typeof CommandState)[keyof typeof CommandState];

/** Why a command ended REJECTED. */
export const CommandRejectReason = {
  /** The fleet manager answered and refused the command. */
  REFUSED: 'REFUSED',
  /** No acknowledgement within COMMAND_TIMEOUT_MS. */
  TIMEOUT: 'TIMEOUT',
  /** The connection was down when sent, or dropped before acknowledgement. */
  DISCONNECTED: 'DISCONNECTED',
} as const;
export type CommandRejectReason = (typeof CommandRejectReason)[keyof typeof CommandRejectReason];

/** The final outcome of one operator command. */
export type CommandAck =
  | {
      readonly commandId: string;
      readonly state: typeof CommandState.ACKNOWLEDGED;
      /** When the acknowledgement arrived, session milliseconds on the authoritative clock. */
      readonly atMs: number;
    }
  | {
      readonly commandId: string;
      readonly state: typeof CommandState.REJECTED;
      readonly reason: CommandRejectReason;
      /** When the rejection was decided, session milliseconds on the authoritative clock. */
      readonly atMs: number;
      /** Fleet-manager explanation when reason is REFUSED; empty otherwise. */
      readonly detail: string;
    };

// ─── Source events ──────────────────────────────────────────────────────────

/**
 * Discrete changes a source reports to the UI. These are the only telemetry
 * facts that may cause a React render; continuous values never do.
 * `atMs` is session milliseconds on the authoritative clock.
 */
export type SourceEvent =
  | { readonly type: 'ROBOT_JOINED'; readonly slot: number; readonly atMs: number }
  | { readonly type: 'ROBOT_LEFT'; readonly slot: number; readonly atMs: number }
  | { readonly type: 'ROBOT_STALE'; readonly slot: number; readonly atMs: number }
  | { readonly type: 'ROBOT_RESTORED'; readonly slot: number; readonly atMs: number }
  | {
      readonly type: 'STATE_CHANGED';
      readonly slot: number;
      readonly atMs: number;
      readonly from: RobotStateCode;
      readonly to: RobotStateCode;
    }
  | { readonly type: 'CONNECTION_CHANGED'; readonly connected: boolean; readonly atMs: number };

export type SourceEventListener = (event: SourceEvent) => void;
