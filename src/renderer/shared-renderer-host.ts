// MSU multiview (?multiview=N): several replays drawn by one page, one WebGL context and one render loop, instead of
// one page (and browser process, context and copy of everything) per replay. Each tile is an ordinary MapView that
// renders into an image of its own at the size its box is shown, which is then copied into that box on one shared,
// transparent, full-window canvas. A paused tile is redrawn a few times a second and a hidden one not at all; between
// redraws its last image is copied again, which costs next to nothing. The same approach BeatKhana's viewer uses.
import {
  HalfFloatType,
  LinearFilter,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
  WebGLRenderTarget,
  type Texture,
} from 'three';
// (UnsignedByteType is the render target default: what async readback needs)

import { MAX_RENDER_FRAME_RATE, nextRenderDeadline } from './render-frame-pacing';
import type { RenderView } from './renderer-lifecycle';
import { effectivePixelRatio } from './render-scale';

/** Where a tile sits on the shared canvas, in device pixels from the top left. */
export interface TileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Tile {
  id: string;
  /** Changes on every attach, so an old lifecycle's dispose can't remove a newer one's view. */
  owner: object | null;
  view: RenderView | null;
  /** The tile's box on the page (its own canvas element, which never gets a context). */
  element: HTMLElement | null;
  renderScale: number;
  /** Redraws per second: the frame cap while playing, a few while paused. */
  fps: number;
  target: WebGLRenderTarget | null;
  cssWidth: number;
  cssHeight: number;
  lastDrawn: number;
  /** When a slower-than-the-loop tile (a paused one) is next due. */
  nextAt: number;
  /** Frames actually redrawn, for the overlay's frame rate readout. */
  frames: number;
  /** After each frame: the shared canvas and this tile's part of it (the overlay's small pictures). */
  afterFrame: ((canvas: HTMLCanvasElement, rect: TileRect) => void) | null;
  lastRect: TileRect | null;
  /**
   * Small JPEGs of this tile for the panel preview (msu:pictures): this many a second, this wide, to this callback.
   * Shrunk on the GPU from the tile's own image and read back without waiting for the GPU. Reading the shared
   * full-window canvas instead stalled every frame (a whole-canvas readback, 12 times a second).
   */
  pictureFps: number;
  pictureWidth: number;
  onPicture: ((blob: Blob) => void) | null;
  pictureAt: number;
  pictureBusy: boolean;
  pictureTarget: WebGLRenderTarget | null;
}

const BLIT_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
// the tile image holds linear colour (three renders into any render target in linear): encode it for the screen here
const BLIT_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
void main() {
  gl_FragColor = vec4(texture2D(map, vUv).rgb, 1.0);
  #include <colorspace_fragment>
  gl_FragColor.a = 1.0;
}`;

// the same, into an 8-bit image for a picture: sRGB-encoded by hand (three writes render targets in linear)
const PICTURE_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
void main() {
  vec3 c = clamp(texture2D(map, vUv).rgb, 0.0, 1.0);
  vec3 srgb = mix(c * 12.92, pow(c, vec3(1.0 / 2.4)) * 1.055 - 0.055, step(vec3(0.0031308), c));
  gl_FragColor = vec4(srgb, 1.0);
}`;

class SharedRendererHost {
  private renderer: WebGLRenderer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private readonly tiles = new Map<string, Tile>();
  private readonly blitMaterial = new ShaderMaterial({
    uniforms: { map: { value: null as Texture | null } },
    vertexShader: BLIT_VERTEX,
    fragmentShader: BLIT_FRAGMENT,
    depthTest: false,
    depthWrite: false,
  });
  private readonly pictureMaterial = new ShaderMaterial({
    uniforms: { map: { value: null as Texture | null } },
    vertexShader: BLIT_VERTEX,
    fragmentShader: PICTURE_FRAGMENT,
    depthTest: false,
    depthWrite: false,
  });
  private readonly pictureCanvas = document.createElement('canvas');
  private readonly blitScene = new Scene();
  private readonly blitCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private frameHandle: number | null = null;
  private nextFrameAt = 0;
  private contextLost = false;
  private width = -1;
  private height = -1;
  private pixelRatio = 1;
  private readonly lostListeners = new Set<() => void>();

  constructor() {
    const quad = new Mesh(new PlaneGeometry(2, 2), this.blitMaterial);
    quad.frustumCulled = false;
    this.blitScene.add(quad);
  }

  get attached() {
    return this.renderer !== null;
  }

  attach(canvas: HTMLCanvasElement) {
    if (this.canvas === canvas) return;
    this.detach();
    this.canvas = canvas;
    this.renderer = new WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      depth: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(0x000000, 0);
    canvas.addEventListener('webglcontextlost', this.handleContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('resize', this.resize);
    this.resize();
    this.startLoop();
  }

  detach() {
    this.stopLoop();
    if (this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored);
    }
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('resize', this.resize);
    for (const tile of this.tiles.values()) this.dropTarget(tile);
    this.renderer?.dispose();
    this.renderer = null;
    this.canvas = null;
    this.width = this.height = -1;
  }

  tile(id: string): Tile {
    let tile = this.tiles.get(id);
    if (!tile) {
      tile = {
        id,
        owner: null,
        view: null,
        element: null,
        renderScale: 1,
        fps: MAX_RENDER_FRAME_RATE,
        target: null,
        cssWidth: -1,
        cssHeight: -1,
        lastDrawn: -1e9,
        nextAt: 0,
        frames: 0,
        afterFrame: null,
        lastRect: null,
        pictureFps: 0,
        pictureWidth: 480,
        onPicture: null,
        pictureAt: -1e9,
        pictureBusy: false,
        pictureTarget: null,
      };
      this.tiles.set(id, tile);
    }
    return tile;
  }

  /** The shared WebGL context was lost: every tile's viewer is told (the overlay reloads the page). */
  onContextLost(listener: () => void) {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  private dropTarget(tile: Tile) {
    tile.target?.dispose();
    tile.target = null;
    tile.pictureTarget?.dispose();
    tile.pictureTarget = null;
    tile.cssWidth = tile.cssHeight = -1;
  }

  private readonly resize = () => {
    const renderer = this.renderer;
    if (!renderer) return;
    this.pixelRatio = Math.min(devicePixelRatio, 2);
    if (renderer.getPixelRatio() !== this.pixelRatio) renderer.setPixelRatio(this.pixelRatio);
    if (innerWidth === this.width && innerHeight === this.height) return;
    this.width = innerWidth;
    this.height = innerHeight;
    renderer.setSize(innerWidth, innerHeight, false);
  };

  private readonly handleContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    this.stopLoop();
    for (const listener of this.lostListeners) listener();
  };

  private readonly handleContextRestored = () => {
    this.contextLost = false;
    for (const tile of this.tiles.values()) {
      this.dropTarget(tile);
      tile.view?.contextRestored?.();
    }
    this.startLoop();
  };

  private readonly handleVisibilityChange = () => {
    if (document.hidden) this.stopLoop();
    else this.startLoop();
  };

  private readonly frame = (timestamp: number) => {
    this.frameHandle = null;
    if (this.contextLost || document.hidden) return;
    this.scheduleFrame();
    const renderer = this.renderer;
    if (!renderer || !this.canvas) return;
    // the loop runs at the fastest tile's rate; each tile redraws at its own
    let cap = 4;
    for (const tile of this.tiles.values()) if (tile.view && tile.element) cap = Math.max(cap, tile.fps);
    const next = nextRenderDeadline(timestamp, this.nextFrameAt, 1000 / cap);
    if (next === null) return;
    this.nextFrameAt = next;
    this.resize();

    // 1. redraw the tiles that are due, each into its own image
    const drawn: { tile: Tile; box: DOMRect }[] = [];
    for (const tile of this.tiles.values()) {
      const box = tile.view && tile.element ? tile.element.getBoundingClientRect() : null;
      if (!box || box.width < 2 || box.height < 2 || box.bottom <= 0 || box.right <= 0) continue;
      if (box.left >= this.width || box.top >= this.height) continue;
      const scale = effectivePixelRatio(devicePixelRatio, tile.renderScale);
      const tw = Math.max(1, Math.round(box.width * scale));
      const th = Math.max(1, Math.round(box.height * scale));
      let fresh = false;
      if (!tile.target) {
        tile.target = new WebGLRenderTarget(tw, th, {
          type: HalfFloatType,
          minFilter: LinearFilter,
          magFilter: LinearFilter,
        });
        fresh = true;
      } else if (tile.target.width !== tw || tile.target.height !== th) {
        tile.target.setSize(tw, th);
        fresh = true;
      }
      if (box.width !== tile.cssWidth || box.height !== tile.cssHeight) {
        tile.cssWidth = box.width;
        tile.cssHeight = box.height;
        tile.view!.setSize(box.width, box.height);
        fresh = true;
      }
      // a tile at the loop's own rate draws every pass (a second "16.7 ms since the last one?" check skipped every
      // other frame on a 70 Hz screen, whose frames are 14.3 ms apart); a slower one keeps its own deadline
      let due = fresh || tile.fps >= cap;
      if (!due) {
        const next = nextRenderDeadline(timestamp, tile.nextAt, 1000 / tile.fps);
        if (next !== null) {
          tile.nextAt = next;
          due = true;
        }
      }
      if (due) {
        tile.lastDrawn = timestamp;
        tile.frames++;
        renderer.autoClear = true;
        renderer.setRenderTarget(tile.target);
        tile.view!.render(renderer);
      }
      drawn.push({ tile, box });
    }
    // 2. copy every image into its box on the shared canvas (viewport y counts from the bottom)
    renderer.setRenderTarget(null);
    renderer.autoClear = false;
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, this.width, this.height);
    renderer.clear(true, false, false);
    const r = this.pixelRatio;
    for (const { tile, box } of drawn) {
      const y = this.height - box.bottom;
      renderer.setViewport(box.left, y, box.width, box.height);
      renderer.setScissor(box.left, y, box.width, box.height);
      renderer.setScissorTest(true);
      this.blitMaterial.uniforms.map!.value = tile.target!.texture;
      renderer.render(this.blitScene, this.blitCamera);
      renderer.setScissorTest(false);
      tile.lastRect = {
        x: Math.round(box.left * r),
        y: Math.round(box.top * r),
        width: Math.round(box.width * r),
        height: Math.round(box.height * r),
      };
    }
    renderer.setViewport(0, 0, this.width, this.height);
    for (const { tile } of drawn) this.takePicture(renderer, tile, timestamp);
    // while the frame can still be read back (small pictures for the panel preview)
    for (const { tile } of drawn) if (tile.afterFrame && tile.lastRect) tile.afterFrame(this.canvas, tile.lastRect);
  };

  /** A small JPEG of a tile, if one is due: drawn small on the GPU, read back asynchronously, encoded off the loop. */
  private takePicture(renderer: WebGLRenderer, tile: Tile, timestamp: number) {
    if (!tile.onPicture || !tile.pictureFps || tile.pictureBusy || !tile.target) return;
    if (timestamp - tile.pictureAt < 1000 / tile.pictureFps - 4) return;
    tile.pictureAt = timestamp;
    const w = Math.max(16, Math.min(tile.pictureWidth, tile.target.width));
    const h = Math.max(1, Math.round((w * tile.target.height) / tile.target.width));
    if (!tile.pictureTarget) tile.pictureTarget = new WebGLRenderTarget(w, h, { depthBuffer: false });
    else if (tile.pictureTarget.width !== w || tile.pictureTarget.height !== h) tile.pictureTarget.setSize(w, h);
    const target = tile.pictureTarget;
    this.pictureMaterial.uniforms.map!.value = tile.target.texture;
    const quad = this.blitScene.children[0] as Mesh;
    quad.material = this.pictureMaterial;
    renderer.setRenderTarget(target);
    renderer.render(this.blitScene, this.blitCamera);
    renderer.setRenderTarget(null);
    quad.material = this.blitMaterial;
    const send = tile.onPicture;
    tile.pictureBusy = true;
    const pixels = new Uint8Array(w * h * 4);
    renderer
      .readRenderTargetPixelsAsync(target, 0, 0, w, h, pixels)
      .then(() => {
        // GL rows run bottom-up
        const image = new ImageData(w, h);
        const row = w * 4;
        for (let y = 0; y < h; y++) image.data.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
        const canvas = this.pictureCanvas;
        if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
        canvas.getContext('2d')?.putImageData(image, 0, 0);
        canvas.toBlob(
          (blob) => {
            tile.pictureBusy = false;
            if (blob) send(blob);
          },
          'image/jpeg',
          0.7,
        );
      })
      .catch(() => {
        tile.pictureBusy = false;
      });
  }

  private startLoop() {
    this.nextFrameAt = 0;
    this.scheduleFrame();
  }

  private scheduleFrame() {
    if (this.frameHandle !== null || this.contextLost || document.hidden || !this.renderer) return;
    this.frameHandle = requestAnimationFrame(this.frame);
  }

  private stopLoop() {
    if (this.frameHandle !== null) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = null;
  }
}

export const sharedRendererHost = new SharedRendererHost();

/**
 * Stands in for RendererLifecycle in a multiview tile: the same calls, but the view is drawn by the shared host into
 * the box of the canvas it is attached to.
 */
export class TileLifecycle {
  private readonly owner = {};
  private readonly tile;

  constructor(id: string) {
    this.tile = sharedRendererHost.tile(id);
    this.tile.owner = this.owner;
  }

  attach(canvas: HTMLCanvasElement) {
    if (this.tile.owner === this.owner) this.tile.element = canvas;
  }

  setView(view: RenderView | null) {
    if (this.tile.owner !== this.owner) return;
    this.tile.view = view;
    this.tile.cssWidth = this.tile.cssHeight = -1; // size it on the next frame
  }

  setRenderScale(scale: number) {
    if (this.tile.owner === this.owner) this.tile.renderScale = scale;
  }

  dispose() {
    if (this.tile.owner !== this.owner) return;
    this.tile.view = null;
    this.tile.element = null;
    this.tile.target?.dispose();
    this.tile.target = null;
    this.tile.cssWidth = this.tile.cssHeight = -1;
  }
}

// for looking at from the browser console / a debugger: window.msuHost
(globalThis as { msuHost?: unknown }).msuHost = sharedRendererHost;
