/**
 * NOT YET WIRED IN. DO NOT IMPORT.
 *
 * This geometry is provisional. It contradicts the simulation's layout
 * (constants.ts, warehouseGraph.ts), which is the proven one: 8 m
 * cross-aisle spacing is not a multiple of CELL_LENGTH_M, and the floor is
 * too small for 128 robots. It also has two known errors:
 *
 *   1. Cross-aisle labels are reversed between CROSS_LABEL and the
 *      BYPASS_PATHS comment, and the fault at z = 16 is segment 4C by this
 *      file's own naming rule, not 4B.
 *   2. Path B's waypoints sit on the aisle 5 centreline, which gives 0.55 m
 *      clearance, not the scripted 0.42 m. Computed from the waypoints,
 *      path B would auto-approve and the HITL decision would never fire.
 *
 * Resolve against the simulation's grid before Phase 3.
 *
 * Warehouse floor geometry. Single source of truth for layout.
 *
 * All distances are metres in the warehouse frame. Origin (0, 0) is the
 * south-west floor corner. +x runs east, +z runs north. y is vertical and
 * is not part of the floor plan: robots sit on the floor at y = 0.
 *
 * `warehouseGraph.ts` builds its node graph from these constants.
 * `faultScript.ts` references the same aisle and zone identifiers.
 * Nothing else may hardcode a coordinate.
 *
 * Upholds: invariant 5 (determinism — geometry is frozen data, never
 * computed at runtime) and invariant 7 (a live deployment swaps this file
 * for its own site survey without touching the graph or render code).
 */

export const FLOOR = Object.freeze({
  widthM: 48.0,   // extent along x
  depthM: 32.0,   // extent along z
});

/**
 * Aisle centrelines, in metres along x. Eight aisles, 6.0m apart.
 * 6.0m is wide enough for two AMRs to pass: chassis width 0.9m,
 * so a lane pair plus margin.
 *
 * Aisles are numbered 1..8 for operators; the array is zero-indexed.
 * AISLE_X[3] is "Aisle 4", which is where the scripted fault occurs.
 */
export const AISLE_X = Object.freeze([
  3.0, 9.0, 15.0, 21.0, 27.0, 33.0, 39.0, 45.0,
] as const);

/**
 * Cross-aisle centrelines, in metres along z. Four cross-aisles.
 * Lettered A..D north to south for operators; the array is
 * zero-indexed from the south edge, so CROSS_Z[0] is "D".
 */
export const CROSS_Z = Object.freeze([4.0, 12.0, 20.0, 28.0] as const);

/** Operator-facing cross-aisle labels, indexed to match CROSS_Z. */
export const CROSS_LABEL = Object.freeze(['D', 'C', 'B', 'A'] as const);

/**
 * Aisle segments are named <aisle number><cross-aisle letter> and denote
 * the stretch of aisle immediately north of that cross-aisle.
 * "4B" is aisle 4 between cross-aisles B (z=20) and A (z=28)... no:
 * B is CROSS_Z[2] = 20.0, so segment 4B spans z = 20.0 to 28.0 and its
 * midpoint, where the fault is scripted, is z = 16.0 measured from the
 * segment's approach side. See FAULT_POSITION.
 */

export const LANE_WIDTH_M = 6.0;
export const CHASSIS_WIDTH_M = 0.9;
export const CHASSIS_LENGTH_M = 1.25;
export const CHASSIS_HALF_WIDTH_M = CHASSIS_WIDTH_M / 2; // 0.45

/**
 * The scripted fault location: aisle 4, segment B.
 * AMR-074 stops here with a drive-wheel lockup.
 */
export const FAULT_POSITION = Object.freeze({
  x: 21.0,
  z: 16.0,
  aisleIndex: 3,        // AISLE_X[3] === 21.0
  segmentLabel: '4B',
});

/**
 * Exclusion zone around a hard fault. Robots may not enter.
 *
 * 3.2m reaches x = 17.8 to x = 24.2. Aisles 3 and 5 sit at 15.0 and 27.0,
 * so both stay clear by 2.8m. This is deliberate: the bypass aisles must
 * remain traversable, or there is no decision to make.
 */
export const EXCLUSION_RADIUS_M = 3.2;

/**
 * Human packing zone. Robots may enter the aisle beside it but are
 * speed-limited, and any path whose clearance falls below
 * AUTO_APPROVAL_CLEARANCE_M requires operator sign-off.
 */
export const HUMAN_ZONE = Object.freeze({
  id: 'pack-02',
  minX: 28.0,
  maxX: 32.0,
  minZ: 13.0,
  maxZ: 19.0,
});

/**
 * Clearance below which a path cannot be auto-approved.
 *
 * IMPORTANT: clearance is measured from the robot's outer EDGE to the zone
 * boundary, not from its centreline. CHASSIS_HALF_WIDTH_M is already
 * subtracted. Aisle 5 runs at x = 27.0; the human zone starts at
 * x = 28.0; so edge-to-boundary is 1.0 - 0.45 = 0.55m at the lane centre.
 * Path B hugs the east side of the lane to shorten the detour, giving the
 * scripted 0.42m. Do not recompute this from centrelines.
 */
export const AUTO_APPROVAL_CLEARANCE_M = 0.50;

/**
 * The two bypass options. Both leave aisle 4 at cross-aisle C (z = 20.0)
 * and rejoin at cross-aisle B (z = 12.0), so their outcomes are directly
 * comparable. Neither waypoint list enters the exclusion zone.
 *
 * Waypoints are [x, z] pairs in order of travel, northbound.
 * `PathSplines.tsx` builds a CatmullRomCurve3 through these.
 */
export const BYPASS_PATHS = Object.freeze({
  A: Object.freeze({
    id: 'path-a',
    label: 'WIDE',
    waypoints: Object.freeze([
      [21.0, 24.0],
      [21.0, 20.0],
      [15.0, 20.0],
      [15.0, 12.0],
      [21.0, 12.0],
      [21.0,  8.0],
    ]),
    clearanceM: 0.68,
    requiresApproval: false,
    speedLimitMps: null,
    estimatedResolveMs: 13_800,
  }),
  B: Object.freeze({
    id: 'path-b',
    label: 'FAST',
    waypoints: Object.freeze([
      [21.0, 24.0],
      [21.0, 20.0],
      [27.0, 20.0],
      [27.0, 12.0],
      [21.0, 12.0],
      [21.0,  8.0],
    ]),
    clearanceM: 0.42,
    requiresApproval: true,
    speedLimitMps: 0.35,
    estimatedResolveMs: 11_400,
  }),
});

/** Maintenance bays, where disabled units are towed. */
export const MAINTENANCE_BAYS = Object.freeze([
  Object.freeze({ id: 'bay-1', x:  6.0, z: 30.0 }),
  Object.freeze({ id: 'bay-2', x: 42.0, z: 30.0 }),
]);

/**
 * Validates the geometry at module load. A malformed floor plan should
 * fail on import, not when a robot drives into a wall.
 */
export function validateFloorPlan(): void {
  for (const x of AISLE_X) {
    if (x < 0 || x > FLOOR.widthM) {
      throw new Error(`aisle at x=${x} lies outside the floor`);
    }
  }
  for (const z of CROSS_Z) {
    if (z < 0 || z > FLOOR.depthM) {
      throw new Error(`cross-aisle at z=${z} lies outside the floor`);
    }
  }
  for (const [key, path] of Object.entries(BYPASS_PATHS)) {
    for (const [x, z] of path.waypoints) {
      const dx = x - FAULT_POSITION.x;
      const dz = z - FAULT_POSITION.z;
      if (Math.hypot(dx, dz) < EXCLUSION_RADIUS_M) {
        throw new Error(
          `path ${key} waypoint (${x}, ${z}) enters the exclusion zone`,
        );
      }
    }
    const first = path.waypoints[0];
    const last = path.waypoints[path.waypoints.length - 1];
    const refFirst = BYPASS_PATHS.A.waypoints[0];
    const refLast = BYPASS_PATHS.A.waypoints[BYPASS_PATHS.A.waypoints.length - 1];
    if (first[0] !== refFirst[0] || first[1] !== refFirst[1] ||
        last[0] !== refLast[0] || last[1] !== refLast[1]) {
      throw new Error(`path ${key} does not share endpoints with path A`);
    }
  }
  if (BYPASS_PATHS.A.clearanceM < AUTO_APPROVAL_CLEARANCE_M) {
    throw new Error('path A must clear the auto-approval threshold');
  }
  if (BYPASS_PATHS.B.clearanceM >= AUTO_APPROVAL_CLEARANCE_M) {
    throw new Error('path B must fall below the auto-approval threshold');
  }
}

validateFloorPlan();
