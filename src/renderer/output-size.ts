import type { Vector2, WebGLRenderer } from 'three';

/**
 * The size of what is being drawn into: the bound render target's, else the canvas's drawing buffer. (MSU multiview
 * draws each tile into a render target of its own, see shared-renderer-host.ts.)
 */
export function outputSize(renderer: WebGLRenderer, out: Vector2): Vector2 {
  const target = renderer.getRenderTarget();
  return target ? out.set(target.width, target.height) : renderer.getDrawingBufferSize(out);
}
