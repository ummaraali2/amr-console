# AMR Console

Real-time fleet control console for autonomous mobile robots in a warehouse.

Built so a manufacturing company could point it at a real fleet by swapping
one implementation of one interface. Frame-time determinism and telemetry
correctness are correctness properties, not performance nice-to-haves. A
dropped frame is a bug. A stale pose drawn as if it were live is a safety
defect.

## Stack

Vite, React 19, TypeScript strict, @react-three/fiber v9, three.js,
zustand v5, Tailwind v4, Vitest, Playwright. Node 20 or 22 LTS, npm.
Static frontend, no backend in production. `server/mockFleet.ts` is
dev-only and never ships.

## Vocabulary

- **AMR** — Autonomous Mobile Robot.
- **Pose** — a position and an orientation. Here: x, z, yaw.
- **Fleet manager** — the server-side system that assigns tasks and routes.
- **HITL** — human-in-the-loop. A decision the system cannot make alone.
- **Stale** — a robot whose last message is older than the staleness
  threshold. Its true position is unknown.
- **Slot** — an index into the telemetry buffer. Robots are assigned slots;
  slots are recycled when robots drop.
- **Draw call** — one instruction from CPU to GPU to render something. The
  main CPU-side rendering cost.
- **Hot path** — code running every animation frame. Anything inside a
  `useFrame` callback.

---

## Invariants

These hold in every session. Violating one is a build failure, not a
tradeoff. State which invariants a file upholds when you finish it.

### 1. Zero allocation in the hot path

Inside any `useFrame` callback and anything it calls: no object literals,
no array literals, no `new`, no `.map` / `.filter` / `.slice` / `.concat`,
no string concatenation, no template literals, no arrow functions created
at call time, no zustand `set()`.

Scratch objects (`Object3D`, `Color`, `Vector3`, `Quaternion`, `Matrix4`)
are allocated once at module scope or in a `useMemo` with an empty
dependency array, then mutated in place.

Number formatting for the DOM uses a pre-allocated character buffer and
`textContent`, never template literals. See `src/lib/formatFixed.ts`.

Why: a minor GC pause costs 1 to 3ms against a 16.6ms budget. One
allocation per frame is 3,600 objects per minute. The collection will land
during the incident, which is the one moment it must not.

### 2. React never re-renders at display rate

React re-renders only on discrete events: an agent emits a line, a robot
changes state code, a robot goes stale or returns, the operator selects a
unit, the operator resolves the HITL decision, the DVR enters or leaves
scrub mode, the connection state changes.

Continuous telemetry reaches the DOM through direct `ref.current.textContent`
writes from a single `useFrame` subscriber. Never through React state.

Budget: under 40 React commits across the full 15-second incident.

### 3. Flat typed buffer is the single source of truth

One `Float32Array`, 12 floats per slot:

```
0  x            7  stateCode
1  z            8  pathId  (-1 if none)
2  yaw          9  srcTimeMs
3  vx          10  lastSeenMs
4  vz          11  slotFlags (bit0 occupied, bit1 stale, bit2 selected)
5  battery
6  motorAmps
```

No per-robot JavaScript object exists in the telemetry or render path.
Identity is the slot index. Durable metadata (robot ID, model, bay,
firmware) lives in a frozen parallel array, read only on selection.

Velocity is a vector, not a scalar. Real fleets publish vectors, and
deriving direction from yaw is wrong for omnidirectional AMRs.

### 4. One draw call per visual layer

Chassis, beacons, totes: one `InstancedMesh` each. Stale indicators reuse
the beacon mesh with a different instance color, not a new mesh.

Never `robots.map(r => <Robot/>)`.

Scene budget: 20 draw calls. Instrumented via
`renderer.info.render.calls`.

### 5. The DVR is deterministic

1800-frame circular buffer (30s at 60Hz) of flat snapshots, plus a separate
append-only event log with millisecond timestamps.

Scrubbing to frame N renders byte-identical output every time. No
re-simulation, no interpolation guessing, no derived state recomputed on
scrub.

Fixed timestep and integer frame counting, never accumulated elapsed time.
Floating-point addition is not associative; accumulation diverges in the
low bits and the DVR lands a frame off.

### 6. Tabular numerals, fixed width

`font-variant-numeric: tabular-nums` on every element whose number changes.
Fixed character width with padding. Units are separate static nodes so they
never move when a number's width changes.

A digit that shifts horizontally during playback is a defect.

### 7. The simulation is a source, not the system

All telemetry enters through `src/engine/TelemetrySource.ts`. Two
implementations: `SimSource` (deterministic, scripted) and `LiveSource`
(WebSocket).

The renderer, DVR, inspector, agent rail, and header import the interface.
None may import a concrete source. Enforced by an ESLint
`no-restricted-imports` rule.

Consequences:

- **Fleet size is a maximum.** `MAX_SLOTS = 512`. A registry maps robot ID
  strings to slots with an occupied flag. Slots recycle after a grace
  period. The buffer is allocated once at startup.

- **Staleness is a rendered state.** If `nowMs - lastSeenMs > 2000`, render
  UNKNOWN: desaturated chassis, beacon off, last pose at 40% opacity. Never
  draw a stale pose as current. An operator acting on a three-second-old
  position is the failure this console exists to prevent.

- **Interpolation is mandatory.** Real AMRs publish at 5 to 20Hz.
  `SimSource` publishes at 10Hz on purpose so the path is exercised from day
  one. Each slot holds two poses; the render loop interpolates with
  `RENDER_DELAY_MS = 120`. Yaw takes the shortest angular path, or robots
  spin the wrong way through the ±π wrap.

- **Order by source time, not arrival.** Discard any message older than the
  newest already applied for that robot; increment `droppedMessages`.

- **One authoritative clock.** The source converts incoming timestamps on
  arrival via rolling-median offset estimation. Never subtract a robot
  timestamp from a browser timestamp outside the source.

- **Commands are async and fallible.** IDLE, SENT, ACKNOWLEDGED, REJECTED.
  Display approval only on ACKNOWLEDGED. Timeout at 3000ms shows REJECTED
  and logs it. Never optimistic success on a safety command.

---

## Design tokens

Defined in `src/design/tokens.ts`. Each semantic color means exactly one
thing. If cyan appears on a border and on a beacon, it has stopped meaning
NOMINAL and become decoration.

```
base      #090A0F    nominal    #00F0FF    text-hi   #E8ECF2
surface   #0F1117    rerouting  #FFB020    text-mid  #9BA3AE
elevated  #161B22    fault      #FF3B30    text-low  #6B7280
grid      #161922    approved   #00E676
rule      8% white   tow        #A855F7
                     unknown    #4B5563
```

Inter or Geist for labels and prose. JetBrains Mono for every number,
coordinate, latency, identifier, and agent log line.

Borders 1px at 8% white. Depth from layered surface values, never drop
shadows. Reference: Foxglove Studio, Linear. If an element does not encode
state, delete it.

---

## Environment constraints

- Node 20 or 22 LTS. Flag any newer runtime feature explicitly.
- Every dependency free and open source. No paid tiers, API keys, accounts,
  or hosted services. Propose alternatives before installing anything that
  needs one.
- Deploy target is Netlify or Vercel, which can set COOP and COEP headers.
  GitHub Pages cannot and is not valid.
- Under 15 production dependencies. Bundle under 600kB gzipped. Report both
  at each gate.
- **Performance numbers are measured at 4x CPU throttle with
  `devicePixelRatio` clamped to 2.** A gate that only passes unthrottled has
  not passed. State the throttle setting with every number you report.

---

## Known sharp edges

- `SharedArrayBuffer` needs cross-origin isolation. Either set COOP/COEP in
  `vite.config.ts` and document the production requirement, or use
  transferable `ArrayBuffer` ping-pong with double buffering. Never silently
  ship a broken worker.
- `InstancedMesh.instanceColor` is null until `setColorAt` is called once.
  Initialize all `MAX_SLOTS` colors before the first frame.
- Unoccupied slots scale their instance matrix to zero. Do not branch inside
  the render loop.
- Raycasting an `InstancedMesh` tests every instance. `raycast = null` on
  beacon and tote meshes; throttle pointer-move.
- Selective bloom: `luminanceThreshold` 1.0 with `toneMapped={false}`. If
  monospace labels glow, the control-room brief has failed.
- Clamp `devicePixelRatio` to 2.
- The sim worker runs its own fixed timestep, uncoupled from
  `requestAnimationFrame`. Backgrounded tabs stop rAF but not the worker:
  the ring buffer keeps filling, render resumes at the live edge, the DVR
  shows the gap honestly.
- WebSocket `onmessage` is main-thread. 128 robots at 10Hz is 1,280 msg/s.
  Decode in a worker or use binary and keep it under 1ms. JSON will not
  hold.

---

## Working protocol

- Before writing code in any phase, give a plan under 15 lines: files
  touched, the one risky decision, how the gate will be verified. Wait for
  go.
- Ask when a requirement is genuinely ambiguous. Do not ask permission for
  things already decided here.
- When a file is finished, state in one line which invariants it upholds.
- If an invariant seems wrong, argue. Do not quietly route around it. A
  silently broken invariant is worse than an argument.
- No placeholder comments. No `// TODO: implement physics`. If a phase is
  too large for one pass, say so and propose a split.
- Prefer deleting code over adding a flag.
- Report gates with numbers and the throttle setting. "Looks smooth" is not
  a gate result.

## Git protocol

- One branch per phase: `phase-N-<slug>`, from `main`.
- Conventional Commits: `feat|fix|perf|refactor|test|chore|docs(scope):
  subject`. Scope is the directory: engine, render, components, store, ci.
- Imperative mood, under 72 characters, no trailing period.
- Body only when the "why" is not obvious from the diff. State the reason,
  not the mechanism.
- Any commit removing a hot-path allocation uses `perf:` and names the
  specific allocation.
- Never commit with a failing typecheck or lint.
- At the end of a phase, do not merge. Report the gate numbers and wait.

## Commit attribution

- No "Generated with Claude Code" line in commit messages.
- No Co-Authored-By trailer.
- No "Generated with Claude Code" line in pull request descriptions.
- The commit author is always the repo owner.

## Definition of done

- 60fps sustained, 128 robots, 4x CPU throttle
- Under 20 draw calls
- Zero major GC events in a 30-second recording
- Under 40 React commits across the incident
- Identical behaviour against `SimSource` and `LiveSource`
- Survives 80ms latency, 2% loss, reordering, disconnect, WebGL context loss
- No stale pose ever renders as live
- No command ever displays approved before acknowledgement
- Keyboard: Space, F, 1, 2, left/right, Esc, ?
- `tsc` clean, `eslint --max-warnings 0` clean, CI green
- Engine coverage above 80%