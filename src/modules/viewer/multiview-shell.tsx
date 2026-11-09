import { useEffect, useRef, useState } from 'react';

import { sharedRendererHost } from '../../renderer/shared-renderer-host';
import { TileContext } from './tile-context';
import { ViewerShell } from './viewer-shell';

/**
 * MSU multiview (?multiview=4&hideUI=true): `count` replay viewers in one page, all drawn by one renderer onto one
 * transparent full-window canvas (shared-renderer-host.ts). The embedding overlay covers its whole screen with this
 * page and says where each tile goes ({ type: 'msu:tiles', tiles: [{ tile, x, y, width, height }] }, CSS pixels);
 * each tile is then talked to like a page of its own, with `tile` on every message (broadcast-bridge.ts).
 * One page instead of four: one browser process, one WebGL context, one copy of the app; a paused or hidden tile
 * costs almost nothing.
 */
type Box = { x: number; y: number; width: number; height: number };

export function MultiviewShell({ count }: { count: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [boxes, setBoxes] = useState<Record<string, Box>>({});

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) sharedRendererHost.attach(canvas);
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: string; tiles?: unknown } | null;
      if (data?.type !== 'msu:tiles' || !Array.isArray(data.tiles)) return;
      const next: Record<string, Box> = {};
      for (const t of data.tiles as Record<string, unknown>[]) {
        const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        next[String(t.tile)] = { x: n(t.x), y: n(t.y), width: n(t.width), height: n(t.height) };
      }
      setBoxes(next);
    };
    window.addEventListener('message', onMessage);
    window.parent.postMessage({ type: 'msu:multiviewReady', count }, '*');
    return () => {
      window.removeEventListener('message', onMessage);
      sharedRendererHost.detach();
    };
  }, [count]);

  return (
    <div className="msu-multiview fixed inset-0 overflow-hidden">
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 size-full" style={{ zIndex: 1 }} />
      {Array.from({ length: count }, (_, i) => {
        const id = String(i);
        const box = boxes[id];
        return (
          <div
            key={id}
            className="absolute overflow-hidden"
            style={
              box
                ? { left: box.x, top: box.y, width: box.width, height: box.height, visibility: 'hidden' }
                : { left: 0, top: 0, width: 0, height: 0, visibility: 'hidden' }
            }
          >
            <TileContext.Provider value={id}>
              <ViewerShell />
            </TileContext.Provider>
          </div>
        );
      })}
    </div>
  );
}
