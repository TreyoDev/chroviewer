export const MAX_RENDER_FRAME_RATE = 120;

const DEADLINE_TOLERANCE_MS = 0.5;
// MSU: an embedding overlay can lower the cap (several viewers on one stream PC), see broadcast-bridge.ts
let frameIntervalMs = 1000 / MAX_RENDER_FRAME_RATE;

// MSU: frames actually drawn, so an embedding overlay can show each viewer's frame rate (broadcast-bridge.ts)
let framesDrawn = 0;
export function countRenderedFrame() {
  framesDrawn++;
}
export function renderedFrames() {
  return framesDrawn;
}

// MSU: called with the 3D canvas right after each frame is drawn, while its picture can still be read (the overlay's
// small pictures for the panel preview, broadcast-bridge.ts)
let afterFrame: ((canvas: HTMLCanvasElement) => void) | null = null;
export function onFrameRendered(callback: ((canvas: HTMLCanvasElement) => void) | null) {
  afterFrame = callback;
}
export function frameRendered(canvas: HTMLCanvasElement) {
  afterFrame?.(canvas);
}

/** Cap the render loop at `fps` frames a second (1…MAX_RENDER_FRAME_RATE; anything else restores the maximum). */
export function setRenderFrameRateCap(fps: number) {
  const cap = Number.isFinite(fps) && fps >= 1 ? Math.min(fps, MAX_RENDER_FRAME_RATE) : MAX_RENDER_FRAME_RATE;
  frameIntervalMs = 1000 / cap;
}

export function nextRenderDeadline(timestamp: number, deadline: number, intervalMs = frameIntervalMs): number | null {
  if (timestamp + DEADLINE_TOLERANCE_MS < deadline) return null;
  const next = deadline + intervalMs;
  return timestamp - next >= intervalMs ? timestamp + intervalMs : next;
}
