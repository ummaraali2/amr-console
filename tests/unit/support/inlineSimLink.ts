import { SAMPLE_RING_CAPACITY } from '../../../src/engine/constants';
import { SimCore } from '../../../src/engine/simCore';
import {
  SampleRingWriter,
  createSampleRing,
  type SampleRingBuffers,
  type SimLink,
  type WorkerToMain,
} from '../../../src/engine/simProtocol';
import type { OperatorCommand } from '../../../src/engine/types';

/**
 * SimLink that runs SimCore on the calling thread, so a test drives the
 * exact simulation the worker runs, tick by tick, with no Worker and no
 * real time. Messages are delivered the way simWorker.ts delivers them:
 * roster, then acknowledgements, then one SAMPLES notification.
 */
export class InlineSimLink implements SimLink {
  readonly ring: SampleRingBuffers = createSampleRing(SAMPLE_RING_CAPACITY, false);
  /** Wall clock reported in samples, ms. Tests set it to model transit delay. */
  wallMs = 0;
  /** When true, commands vanish: the fleet manager never answers. */
  dropCommands = false;
  private sim: SimCore | null = null;
  private deliver: ((message: WorkerToMain) => void) | null = null;

  get core(): SimCore {
    if (this.sim === null) throw new Error('InlineSimLink: not open');
    return this.sim;
  }

  open(seed: number, fleetSize: number, onMessage: (message: WorkerToMain) => void): void {
    this.sim = new SimCore({
      seed,
      fleetSize,
      writer: new SampleRingWriter(this.ring),
      wallClockMs: () => this.wallMs,
    });
    this.deliver = onMessage;
    this.flush(0);
  }

  send(command: OperatorCommand): void {
    if (!this.dropCommands) this.sim?.submitCommand(command);
  }

  close(): void {
    this.sim = null;
    this.deliver = null;
  }

  /** Steps the simulation until `frame` ticks have run, then delivers what the worker would post. */
  advanceTo(frame: number): void {
    const sim = this.sim;
    if (sim === null) return;
    let published = 0;
    while (sim.frame < frame) published += sim.step();
    this.flush(published);
  }

  private flush(published: number): void {
    const sim = this.sim;
    const deliver = this.deliver;
    if (sim === null || deliver === null) return;
    const joined = sim.takeJoins();
    if (joined.length > 0) deliver({ type: 'ROSTER', joined });
    for (const commandId of sim.takeDueAcks()) deliver({ type: 'ACK', commandId, accepted: true, detail: '' });
    if (published > 0) deliver({ type: 'SAMPLES' });
  }
}
