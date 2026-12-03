import { describe, expect, it } from 'vitest';
import { AISLE_COUNT, CELL_LENGTH_M, CROSS_AISLE_COUNT } from '../../src/engine/constants';
import {
  LANES_PER_CROSS_AISLE,
  MAX_STEP_CELLS,
  MAX_TRANSITIONS,
  NONE,
  SEGMENT_AISLE,
  SEGMENT_LANE,
  WarehouseGraph,
} from '../../src/engine/warehouseGraph';

const g = new WarehouseGraph();
const S = g.segmentCount;

describe('WarehouseGraph topology', () => {
  it('has one node per aisle per lane', () => {
    expect(g.nodeCount).toBe(AISLE_COUNT * CROSS_AISLE_COUNT * LANES_PER_CROSS_AISLE);
  });

  it('runs aisles one-way, alternating, and lanes one each way per cross-aisle', () => {
    for (let s = 0; s < S; s++) {
      if (g.segKind[s] === SEGMENT_AISLE) {
        expect(g.segDirZ[s]).toBe(g.segLine[s] % 2 === 0 ? 1 : -1);
        expect(g.segDirX[s]).toBe(0);
      } else {
        expect(g.segKind[s]).toBe(SEGMENT_LANE);
        expect(g.segDirX[s]).toBe(g.segLine[s] % 2 === 1 ? 1 : -1);
        expect(g.segDirZ[s]).toBe(0);
      }
    }
  });

  it('spaces every pair of neighbouring cells exactly one cell length apart', () => {
    const step = new Int32Array(MAX_STEP_CELLS);
    let checked = 0;
    for (let cell = g.nodeCount; cell < g.cellCount; cell++) {
      const target = g.pickCells[0] === cell ? g.pickCells[1] : g.pickCells[0];
      const n = g.nextStep(cell, target, step);
      let prev = cell;
      for (let k = 0; k < n; k++) {
        const d = Math.hypot(g.cellX[step[k]] - g.cellX[prev], g.cellZ[step[k]] - g.cellZ[prev]);
        expect(d).toBeCloseTo(CELL_LENGTH_M, 9);
        prev = step[k];
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(g.cellCount - g.nodeCount);
  });

  it('ends every step on an interior cell, so no robot can stop inside an intersection', () => {
    const step = new Int32Array(MAX_STEP_CELLS);
    for (let cell = g.nodeCount; cell < g.cellCount; cell++) {
      for (const target of [g.pickCells[0], g.pickCells[g.pickCells.length - 1]]) {
        const n = g.nextStep(cell, target, step);
        expect(g.isNode(step[n - 1])).toBe(false);
        for (let k = 0; k < n - 1; k++) expect(g.isNode(step[k])).toBe(true);
      }
    }
  });

  it('reaches every aisle from every segment', () => {
    for (let x = 0; x < S; x++) {
      if (g.segCellCount[x] === 0) continue;
      for (let y = 0; y < S; y++) {
        if (g.segKind[y] !== SEGMENT_AISLE || g.segCellCount[y] === 0) continue;
        expect(Number.isFinite(g.routeDistance[x * S + y]), `segment ${x} to aisle segment ${y}`).toBe(true);
      }
    }
  });

  it('forbids lane-to-opposite-lane U-turns unless the U-turn is the only way on', () => {
    let forced = 0;
    for (let s = 0; s < S; s++) {
      if (g.segKind[s] !== SEGMENT_LANE) continue;
      const moves: number[] = [];
      for (let k = 0; k < MAX_TRANSITIONS; k++) {
        const t = g.transitionTo[s * MAX_TRANSITIONS + k];
        if (t !== NONE) moves.push(k);
      }
      expect(moves.length).toBeGreaterThan(0);
      for (const k of moves) {
        const t = g.transitionTo[s * MAX_TRANSITIONS + k];
        const viaLink = g.transitionVia[s * MAX_TRANSITIONS + k] !== NONE;
        if (viaLink && g.segKind[t] === SEGMENT_LANE) {
          expect(moves.length).toBe(1);
          forced++;
        }
      }
    }
    expect(forced).toBe(2);
  });

  it('tracks cell ownership and segment load', () => {
    const graph = new WarehouseGraph();
    const cell = graph.pickCells[5];
    const seg = graph.cellSegment[cell];
    expect(graph.reserve(cell, 1)).toBe(true);
    expect(graph.reserve(cell, 1)).toBe(true);
    expect(graph.reserve(cell, 2)).toBe(false);
    expect(graph.segmentLoad[seg]).toBe(1);
    graph.release(cell, 2);
    expect(graph.cellOwner[cell]).toBe(1);
    graph.release(cell, 1);
    expect(graph.cellOwner[cell]).toBe(NONE);
    expect(graph.segmentLoad[seg]).toBe(0);
  });
});
