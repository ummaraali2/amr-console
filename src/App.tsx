import type { ReactNode } from 'react';

/**
 * Console shell: six fixed zones.
 *
 *   ┌──────────────────── command header ────────────────────┐
 *   │ agent rail │        3D viewport          │ inspector   │
 *   │            │      ┌─ HITL card ─┐        │             │
 *   ├──────────────────── DVR scrubber ──────────────────────┤
 *
 * Rails and bars are fixed-size so the viewport is the only element that
 * resizes; the canvas never reflows because a panel's content changed.
 */
export function App() {
  return (
    <div className="grid h-full min-w-[1280px] grid-cols-[var(--spacing-rail)_minmax(0,1fr)_var(--spacing-rail)] grid-rows-[var(--spacing-header)_minmax(0,1fr)_var(--spacing-dvr)] bg-base text-text-hi">
      <header
        data-zone="command-header"
        className="col-span-3 flex items-center border-b border-rule bg-surface px-4"
      >
        <ZoneCaption>command header</ZoneCaption>
      </header>

      <aside
        data-zone="agent-rail"
        aria-label="Agent stream"
        className="flex flex-col border-r border-rule bg-surface p-4"
      >
        <ZoneCaption>agent stream</ZoneCaption>
      </aside>

      <main data-zone="viewport" aria-label="Fleet view" className="relative bg-base p-4">
        <ZoneCaption>fleet viewport</ZoneCaption>
        <section
          data-zone="hitl"
          aria-label="Operator decision"
          className="absolute bottom-4 left-1/2 min-h-44 w-hitl -translate-x-1/2 border border-rule bg-elevated p-4"
        >
          <ZoneCaption>hitl approval</ZoneCaption>
        </section>
      </main>

      <aside
        data-zone="unit-inspector"
        aria-label="Unit inspector"
        className="flex flex-col border-l border-rule bg-surface p-4"
      >
        <ZoneCaption>unit inspector</ZoneCaption>
      </aside>

      <footer
        data-zone="dvr"
        aria-label="DVR"
        className="col-span-3 flex items-center border-t border-rule bg-surface px-4"
      >
        <ZoneCaption>dvr scrubber</ZoneCaption>
      </footer>
    </div>
  );
}

function ZoneCaption({ children }: { children: ReactNode }) {
  return (
    <span className="font-mono text-caption tracking-widest text-text-low uppercase">
      {children}
    </span>
  );
}
