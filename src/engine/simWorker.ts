import { SIM_TICK_HZ } from './constants';
import { SimCore, frameToMs } from './simCore';
import { SampleRingWriter, attachSampleRing, type MainToWorker, type WorkerToMain } from './simProtocol';

/**
 * Worker entry: runs SimCore on its own fixed timestep, uncoupled from the
 * page's requestAnimationFrame.
 *
 * On every wake it steps exactly the ticks due since start (integer frame
 * count against the clock, never accumulated), posts roster changes and
 * acknowledgements, then one SAMPLES notification. When the page is in a
 * background tab, rendering stops but this loop does not: the sample ring
 * keeps filling, and the page resumes at the live edge.
 */

interface WorkerScope {
  postMessage(message: WorkerToMain): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

/** Most ticks stepped per wake (10 s), so a long stall catches up in slices instead of freezing the worker. */
const MAX_TICKS_PER_WAKE = 600;

let core: SimCore | null = null;
let startMs = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

function post(message: WorkerToMain): void {
  scope.postMessage(message);
}

function wake(): void {
  timer = null;
  const sim = core;
  if (sim === null) return;
  try {
    const due = Math.floor(((performance.now() - startMs) * SIM_TICK_HZ) / 1000);
    let published = 0;
    for (let n = 0; sim.frame < due && n < MAX_TICKS_PER_WAKE; n++) published += sim.step();

    const joined = sim.takeJoins();
    if (joined.length > 0) post({ type: 'ROSTER', joined });
    for (const commandId of sim.takeDueAcks()) post({ type: 'ACK', commandId, accepted: true, detail: '' });
    if (published > 0) post({ type: 'SAMPLES' });

    const nextTickAt = startMs + frameToMs(sim.frame + 1);
    timer = setTimeout(wake, Math.max(0, nextTickAt - performance.now()));
  } catch (error) {
    core = null;
    post({ type: 'FAULT', message: error instanceof Error ? error.message : String(error) });
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case 'INIT': {
      const ring = attachSampleRing(message.ringHeader, message.ringData);
      core = new SimCore({
        seed: message.seed,
        fleetSize: message.fleetSize,
        writer: new SampleRingWriter(ring),
        wallClockMs: () => performance.timeOrigin + performance.now(),
      });
      startMs = performance.now();
      post({ type: 'ROSTER', joined: core.takeJoins() });
      wake();
      return;
    }
    case 'COMMAND':
      core?.submitCommand(message.command);
      return;
    case 'STOP':
      core = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      return;
  }
};
