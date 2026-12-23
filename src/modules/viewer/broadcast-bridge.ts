// MSU broadcast mode, for embedding ChroViewer in a stream overlay:
//   ?hideUI=true   only the 3D view: no map card, controls, buttons or source picker, and settings changes are
//                  not saved (an embedded copy must not overwrite someone's own viewer settings)
// The page it is embedded in can then talk to it with window.postMessage:
//   to the viewer:   { type: 'msu:settings', settings: { masterVolume: 0.4, songVolume: 1, … } }   (numbers/booleans only,
//                    plus graphicsQuality: 'high' | 'medium' | 'low' | 'none' (the mirror; a change rebuilds the scene);
//                    also replayCameraLockPitch + replayCameraPitchUp / replayCameraPitchDown (degrees above and
//                    below level the look may go) and replayCameraPitchHold (1 / -1: sit at the up / down limit to
//                    show it, 0: follow the player); replayCameraFov (the first-person camera's field of view in
//                    degrees, 30 to 120) and replayCameraDepthOffset (metres the camera sits in front of the
//                    head along the track, negative = behind it; world space, so it does not turn with the head);
//                    a player's own colours: customColors + preferReplayColors (booleans) and leftColor, rightColor,
//                    environmentLeft/Right(Boost)Color ("#rrggbb") for the sabers, notes and lights;
//                    and the flying hit scores: overrideHsvProfile + preferReplayHsvProfile (booleans) and
//                    hsvProfile, a HitScoreVisualizer config as a JSON STRING of at most 32 KB (one this viewer's
//                    HSV reader does not take is ignored; re-sending the same one changes nothing). For the
//                    stream's own look whatever the player uses: { overrideHsvProfile: true,
//                    preferReplayHsvProfile: false, hsvProfile: "<json>" }. Replays and live replays alike.)
//   The page's ?settings={…} (same names) is applied from the start in broadcast mode, so a viewer starts at the
//   right quality instead of rebuilding when the first msu:settings comes in
//                    { type: 'msu:play' } / { type: 'msu:pause' }
//                    { type: 'msu:seek', time: 12.5 }      (song seconds; how several overlays stay on the same moment)
//                    { type: 'msu:load', token: 7, scoreIdBL | scoreId | replayUrl[, mapHash] }   (another replay, same page;
//                    `mapHash`, also ?mapHash= beside ?replayUrl=: its map, to be fetched beside the replay)
//                    { type: 'msu:frameRate', fps: 30 }    (cap the render loop; while paused it draws 4 a second)
//                    { type: 'msu:release' }               (about to be removed: give the WebGL context back now)
//                    { type: 'msu:pictures', fps: 12, width: 480 }   (send small JPEGs of the view; fps 0 stops)
//                    { type: 'msu:unlock' }                (the user clicked the page: start the music if it was held)
//   from the viewer: { type: 'msu:state', playing, ended, time, duration, loaded, token }   (on every change, at most
//                    4×/s; `token`: the last msu:load whose replay is now in, 0 for the one in the URL)
//                    { type: 'msu:ended' }                                         (once, when playback reaches the end)
//                    { type: 'msu:fps', fps }       (frames drawn in the last 2 s, per second)
//                    { type: 'msu:contextLost' }   (the browser took the WebGL context away: the parent reloads us)
//                    { type: 'msu:audio', blocked }   (the browser is holding the music back until the user clicks
//                    the page: autoplay rules. OBS never does; a browser window can. Sent when it changes)
//                    { type: 'msu:picture', blob, token }   (a JPEG of the view, as asked for with msu:pictures; the
//                    overlay passes them to the panel preview so it doesn't render every replay a second time)
// Live replays from a TournamentAssistant server (../live/ta-live.ts, use-ta-live.ts):
//   ?taLive=<source>[&taDelay=1000][&taWaitText=…]   or, on a page that is already open (and for multiview tiles),
//   to the viewer:   { type: 'msu:load', token: 7, taLive: <source>, taDelay?: 1000 }   (taLive: null stops it)
//                    <source> is TA's own address, wss://host:8676/live/u/<platformId>, or this server's
//                    pass-through, /ta-live/host:8676/u/<platformId> (src/server/ta-live-relay.ts).
//                    The viewer then needs nothing more: it waits (black, or taWaitText) until the player starts a
//                    song, fetches the map itself, plays taDelay ms behind the player, holds the last frame after
//                    the song and plays the next one on the same socket. `token` counts as shown at once.
//                    { type: 'msu:preload', mapHash }   (fetch a map before its song starts: on screen sooner)
//                    { type: 'msu:liveSync', songStartServerMs }   (all viewers of a match on the same beat: players
//                    start a song some tens or hundreds of ms apart and each viewer shows its own player exactly
//                    taDelay behind, so the pictures are that far apart too. Take songStartServerMs from each
//                    viewer's msu:live once they are watching, send the LARGEST to all of them, and each shows its
//                    player at that common song time instead. Per song: forgotten when the next one starts; null
//                    turns it off. One more than 6 s from the viewer's own is ignored, and so is any once the player has paused.)
//                    msu:pause holds the picture (socket stays open), msu:play picks the stream up again;
//                    msu:seek does nothing while live.
//   from the viewer: { type: 'msu:live', status, connected, held, source, playerId, streamId, mapHash, difficulty,
//                    characteristic, modifiers, at, songTime, liveSongTime, latestSongTime, songStartServerMs, syncedTo,
//                    delayMs, behindMs,
//                    score, maxScore, accuracy, combo, liveScore, completion, finalScore }   (4×/s and on every
//                    change of status while live; fields: TaLiveSnapshot in use-ta-live.ts. status: connecting |
//                    waiting | loading | buffering | watching | paused | ended | reconnecting | error)
//                    msu:state goes on as for a replay (time = the song time on screen).
// Live replays of players using the One Fifteen mod (../live/use-play-live.ts): the page has the feed, not the viewer.
//   to the viewer:   { type: 'msu:load', token: 7, play: true }   (another player: forgets the one before)
//                    { type: 'msu:batches', batches: [Uint8Array, …] }   (that player's batches in order, each as the mod
//                    sent it: all there are after a load, then the new ones. The first of a new run begins a new song)
//                    { type: 'msu:playAt', runId, zeroAt, clock }   (this run's song time 0 is on screen at `zeroAt`, server
//                    time in ms; `clock`: the server's clock less this PC's. The same for every player of a match)
//   from the viewer: msu:live as above, with fewer fields (PlayLiveSnapshot). Play, pause and seek do nothing.
// Multiview (?multiview=4, multiview-shell.tsx): one page holds several viewers ("tiles") drawn by one renderer.
//   Every message above then carries `tile: "0"…`: to the page, it says which tile it is for (others ignore it); from
//   the page, which tile sent it. Plus, to the page: { type: 'msu:tiles', tiles: [{ tile, x, y, width, height }] }
//   (CSS pixels in the page; a tile not listed is hidden and not drawn).
// Browsers cap live WebGL contexts per site (Firefox: 16), and a removed iframe's context is only freed when the
// garbage collector gets to it, so an overlay that swaps viewers a lot releases them itself.
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

import { MAX_HSV_PROFILE_BYTES, parseHitScoreVisualizerProfile } from '../../core/replay/hit-score-visualizer-profile';
import type { Replay } from '../../core/replay/types';
import type { ViewerSettings } from '../../core/viewer-settings';
import {
  MAX_RENDER_FRAME_RATE,
  onFrameRendered,
  renderedFrames,
  setRenderFrameRateCap,
} from '../../renderer/render-frame-pacing';
import { sharedRendererHost, type TileRect } from '../../renderer/shared-renderer-host';
import { isTaLiveSource } from '../live/ta-live';
import type { PlayLiveSnapshot } from '../live/use-play-live';
import type { TaLiveSnapshot } from '../live/use-ta-live';

/** A paused viewer still redraws every frame; with several on one stream PC that adds up, so it slows right down. */
const PAUSED_FPS = 4;

/** Settings the parent page may change: plain numbers and booleans that exist on ViewerSettings,
 * plus the quality name. */
/** Colours a page may set ("#rrggbb"): a player's own saber colours, and the lights that go with them. */
const COLOR_KEYS = [
  'leftColor',
  'rightColor',
  'environmentLeftColor',
  'environmentRightColor',
  'environmentLeftBoostColor',
  'environmentRightBoostColor',
] as const satisfies ReadonlyArray<keyof ViewerSettings>;
const ALLOWED = new Set<keyof ViewerSettings>([
  'masterVolume',
  'songVolume',
  'hitsoundVolume',
  'masterMuted',
  'songMuted',
  'hitsounds',
  'staticLights',
  'renderScale',
  'graphicsQuality',
  'screenDisplacementEffects',
  'fog',
  'showSabers',
  'showSaberTrails',
  'showHeadset',
  'replayCameraFov',
  'replayCameraDepthOffset',
  'replayCameraLockPitch',
  'replayCameraPitchUp',
  'replayCameraPitchDown',
  'replayCameraPitchHold',
  'overrideHsvProfile',
  'preferReplayHsvProfile',
  'hsvProfile',
  'customColors',
  'preferReplayColors',
  'preferReplayEnvironment',
  ...COLOR_KEYS,
]);
const BOOLEAN_ONLY = new Set<keyof ViewerSettings>([
  'fog',
  'overrideHsvProfile',
  'preferReplayHsvProfile',
  'customColors',
  'preferReplayColors',
]);
const QUALITIES = new Set(['high', 'medium', 'low', 'none']);
/** Number range per setting (volumes and the render scale go up to 4). */
const RANGE: Partial<Record<keyof ViewerSettings, [number, number]>> = {
  replayCameraFov: [30, 120],
  replayCameraDepthOffset: [-3, 3],
  replayCameraPitchUp: [0, 90],
  replayCameraPitchDown: [0, 90],
  replayCameraPitchHold: [-1, 1],
  renderScale: [0.25, 2],
};

interface BridgeTransport {
  playing: boolean;
  ended: boolean;
  time: number;
  duration: number;
  play: () => unknown;
  pause: () => unknown;
  seek: (time: number) => unknown;
  /** Starts the music if the browser held it back (and picks up at the right moment); true if it now plays. */
  unlockAudio?: () => Promise<boolean>;
  unlockHitsounds?: () => unknown;
}

type SharedLink = { scoreIdBL?: string; scoreId?: string; replayUrl?: string; mapHash?: string };

/** MSU: live replays from TournamentAssistant, as the bridge sees them. */
export interface BridgeLive {
  /** Follow this source (null: stop). */
  load: (request: { source: string; delayMs?: number } | null) => void;
  preload: (mapHash: string) => void;
  setSongStart: (songStartServerMs: number | null) => void;
  status: string;
  streamId: string;
  snapshot: () => TaLiveSnapshot | PlayLiveSnapshot | null;
  /** The same for a player using the One Fifteen mod. */
  play: {
    start: () => void;
    push: (batches: Uint8Array[]) => void;
    playAt: (runId: string, zeroAt: number, clock: number) => void;
  };
}
const linkKey = (l: SharedLink) => l.scoreIdBL ?? l.scoreId ?? l.replayUrl ?? '';

export function useBroadcastBridge(
  enabled: boolean,
  transport: BridgeTransport,
  pageLoaded: boolean,
  setSettings: Dispatch<SetStateAction<ViewerSettings>>,
  loadShared: (link: SharedLink) => void,
  replayRef: MutableRefObject<Replay | null>,
  /** MSU multiview: this viewer's tile, or null for a page of its own. */
  tile: string | null = null,
  live: BridgeLive | null = null,
) {
  // to the parent page, labelled with the tile it came from
  const post = (message: Record<string, unknown>) =>
    window.parent.postMessage(tile === null ? message : { ...message, tile }, '*');
  // msu:load: the load we're waiting for, and the replay that was showing when it was asked for
  const pending = useRef<{ token: number; before: Replay | null } | null>(null);
  const shownToken = useRef(0);
  const shownLink = useRef('');
  const loadSharedRef = useRef(loadShared);
  loadSharedRef.current = loadShared;
  const liveRef = useRef(live);
  liveRef.current = live;
  if (
    pending.current &&
    replayRef.current !== null &&
    replayRef.current !== pending.current.before &&
    transport.duration > 0
  ) {
    shownToken.current = pending.current.token;
    pending.current = null;
  }
  const loaded = pageLoaded && pending.current === null;
  const transportRef = useRef(transport);
  transportRef.current = transport;

  useEffect(() => {
    if (!enabled || window.parent === window) return;
    let released = false; // we gave the context back on purpose (msu:release): not a loss to report
    let fps = MAX_RENDER_FRAME_RATE;
    const host = tile === null ? null : sharedRendererHost.tile(tile);
    const applyFrameRate = () => {
      const cap = transportRef.current.playing ? fps : Math.min(fps, PAUSED_FPS);
      if (host) host.fps = cap;
      else setRenderFrameRateCap(cap);
    };
    applyFrameRate();
    const pacing = setInterval(applyFrameRate, 500); // follows play/pause, whoever started it
    // frames drawn per second, every 2 s: { type: 'msu:fps', fps }
    const drawnFrames = () => (host ? host.frames : renderedFrames());
    let frames = drawnFrames(),
      at = performance.now();
    const fpsReport = setInterval(() => {
      const now = performance.now(),
        n = drawnFrames();
      // and how big it really draws: the largest canvas (3D view) in device pixels, or the tile's own image
      const canvas = [...document.querySelectorAll('canvas')].sort(
        (a, b) => b.width * b.height - a.width * a.height,
      )[0];
      const size = host
        ? host.target
          ? [host.target.width, host.target.height]
          : null
        : canvas
          ? [canvas.width, canvas.height]
          : null;
      post({ type: 'msu:fps', fps: Math.round(((n - frames) * 1000) / (now - at)), size });
      frames = n;
      at = now;
    }, 2000);
    // msu:pictures: copy the frame just drawn onto a small canvas (it can only be read before the browser shows it),
    // then encode it off the render path; one at a time, so a slow encode drops pictures, not frames
    const pictures = { fps: 0, width: 480 };
    let pictureAt = 0,
      encoding = false;
    const small = document.createElement('canvas');
    const takePicture = (canvas: HTMLCanvasElement, rect: TileRect) => {
      if (!pictures.fps || encoding || !rect.width || !rect.height) return;
      const now = performance.now();
      if (now - pictureAt < 1000 / pictures.fps - 4) return;
      pictureAt = now;
      const w = Math.min(pictures.width, rect.width);
      const h = Math.max(1, Math.round((w * rect.height) / rect.width));
      if (small.width !== w || small.height !== h) Object.assign(small, { width: w, height: h });
      small.getContext('2d')?.drawImage(canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, w, h);
      encoding = true;
      small.toBlob(
        (blob) => {
          encoding = false;
          if (blob) post({ type: 'msu:picture', blob, token: shownToken.current });
        },
        'image/jpeg',
        0.7,
      );
    };
    if (host) host.onPicture = (blob) => post({ type: 'msu:picture', blob, token: shownToken.current });
    else onFrameRendered((canvas) => takePicture(canvas, { x: 0, y: 0, width: canvas.width, height: canvas.height }));
    // the music's AudioContext is made while the replay loads, before anyone has clicked the page, so a browser can
    // hold it back (autoplay rules) and it is asked to start only once. Ask again every second while playing, and
    // when the page says it was clicked; tell the page while it is held, so it can say "click to turn on the music".
    // (Chromium's resume() can wait forever without a click: give each try a deadline.)
    let unlocking = false;
    let blockedSent: boolean | null = null;
    const tryUnlock = () => {
      const t = transportRef.current;
      if (unlocking || !t.unlockAudio || !t.playing) return;
      unlocking = true;
      const deadline = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500));
      void Promise.race([t.unlockAudio(), deadline])
        .catch(() => false)
        .then((ok) => {
          unlocking = false;
          if (blockedSent !== !ok) {
            blockedSent = !ok;
            post({ type: 'msu:audio', blocked: !ok });
          }
        });
    };
    const audioRetry = setInterval(tryUnlock, 1000);
    let lastHsvProfile: string | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as {
        type?: string;
        settings?: Record<string, unknown>;
        time?: unknown;
        tile?: unknown;
      } | null;
      if (!data || typeof data !== 'object') return;
      if (tile !== null && String(data.tile) !== tile) return; // another tile's
      if (data.type === 'msu:settings' && data.settings && typeof data.settings === 'object') {
        const patch: Partial<ViewerSettings> = {};
        for (const [key, value] of Object.entries(data.settings)) {
          if (!ALLOWED.has(key as keyof ViewerSettings)) continue;
          if (key === 'graphicsQuality') {
            if (typeof value === 'string' && QUALITIES.has(value))
              patch.graphicsQuality = value as ViewerSettings['graphicsQuality'];
          } else if (key === 'hsvProfile') {
            // the same string again is the usual case (the overlay re-sends its settings): parse only a new one
            if (
              typeof value === 'string' &&
              value.length <= MAX_HSV_PROFILE_BYTES &&
              (value === lastHsvProfile || parseHitScoreVisualizerProfile(value).isOk())
            ) {
              lastHsvProfile = value;
              patch.hsvProfile = value;
            }
          } else if ((COLOR_KEYS as readonly string[]).includes(key)) {
            if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value))
              (patch as Record<string, unknown>)[key] = value;
          } else if (BOOLEAN_ONLY.has(key as keyof ViewerSettings)) {
            if (typeof value === 'boolean') (patch as Record<string, unknown>)[key] = value;
          } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
            const [lo, hi] = RANGE[key as keyof ViewerSettings] ?? [0, 4];
            (patch as Record<string, unknown>)[key] =
              typeof value === 'number' ? Math.max(lo, Math.min(value, hi)) : value;
          }
        }
        // unchanged values keep the same object: a re-sent quality must not rebuild the scene
        setSettings((current) =>
          Object.entries(patch).some(([k, v]) => current[k as keyof ViewerSettings] !== v)
            ? { ...current, ...patch }
            : current,
        );
      }
      if (data.type === 'msu:play') void transportRef.current.play();
      if (data.type === 'msu:unlock') {
        transportRef.current.unlockHitsounds?.();
        unlocking = false;
        tryUnlock();
      }
      if (data.type === 'msu:pause') void transportRef.current.pause();
      if (data.type === 'msu:liveSync') {
        const start = (data as { songStartServerMs?: unknown }).songStartServerMs;
        if (start === null || (typeof start === 'number' && Number.isFinite(start)))
          liveRef.current?.setSongStart(start);
      }
      if (data.type === 'msu:preload') {
        const hash = (data as { mapHash?: unknown }).mapHash;
        if (typeof hash === 'string' && /^[0-9a-f]{40}$/i.test(hash)) liveRef.current?.preload(hash.toUpperCase());
      }
      if (data.type === 'msu:load' && 'taLive' in data && liveRef.current) {
        const d = data as { taLive?: unknown; taDelay?: unknown; token?: unknown };
        const source = typeof d.taLive === 'string' && isTaLiveSource(d.taLive) ? d.taLive : null;
        if (source === null && d.taLive !== null) return; // not an address we take
        pending.current = null;
        shownLink.current = source === null ? '' : `ta:${source}`;
        shownToken.current = typeof d.token === 'number' ? d.token : 0;
        liveRef.current.load(
          source === null
            ? null
            : { source, delayMs: typeof d.taDelay === 'number' && Number.isFinite(d.taDelay) ? d.taDelay : undefined },
        );
        return;
      }
      if (data.type === 'msu:batches') {
        const { batches } = data as { batches?: unknown };
        if (Array.isArray(batches))
          liveRef.current?.play.push(batches.filter((b): b is Uint8Array => b instanceof Uint8Array));
      }
      if (data.type === 'msu:playAt') {
        const { runId, zeroAt, clock } = data as { runId?: unknown; zeroAt?: unknown; clock?: unknown };
        if (typeof runId === 'string' && Number.isFinite(zeroAt) && Number.isFinite(clock))
          liveRef.current?.play.playAt(runId, zeroAt as number, clock as number);
      }
      if (data.type === 'msu:load' && 'play' in data && liveRef.current) {
        const { token } = data as { token?: unknown };
        pending.current = null;
        shownLink.current = '';
        shownToken.current = typeof token === 'number' ? token : 0;
        liveRef.current.play.start();
        return;
      }
      if (data.type === 'msu:load') {
        const d = data as SharedLink & { token?: unknown };
        const link: SharedLink = {};
        if (typeof d.scoreIdBL === 'string' && /^\d+$/.test(d.scoreIdBL)) link.scoreIdBL = d.scoreIdBL;
        else if (typeof d.scoreId === 'string' && /^\d+$/.test(d.scoreId)) link.scoreId = d.scoreId;
        else if (typeof d.replayUrl === 'string' && /^https:\/\/\S+\.bsor$/i.test(d.replayUrl))
          link.replayUrl = d.replayUrl;
        if (link.replayUrl && typeof d.mapHash === 'string' && /^[0-9a-f]{40}$/i.test(d.mapHash)) link.mapHash = d.mapHash;
        const token = typeof d.token === 'number' ? d.token : 0;
        if (!linkKey(link)) return;
        void transportRef.current.pause();
        if (linkKey(link) === shownLink.current && pending.current === null) {
          shownToken.current = token; // already showing it: nothing to load
        } else {
          shownLink.current = linkKey(link);
          pending.current = { token, before: replayRef.current };
          loadSharedRef.current(link);
        }
      }
      if (data.type === 'msu:frameRate' && typeof (data as { fps?: unknown }).fps === 'number') {
        fps = (data as { fps: number }).fps;
        applyFrameRate();
      }
      if (data.type === 'msu:pictures') {
        const d = data as { fps?: unknown; width?: unknown };
        pictures.fps = typeof d.fps === 'number' && Number.isFinite(d.fps) ? Math.max(0, Math.min(d.fps, 30)) : 0;
        if (typeof d.width === 'number' && Number.isFinite(d.width))
          pictures.width = Math.max(64, Math.min(d.width, 1920));
        if (host) Object.assign(host, { pictureFps: pictures.fps, pictureWidth: pictures.width });
      }
      // one shared context in multiview: never given back for one tile
      if (data.type === 'msu:release' && tile === null) {
        released = true;
        for (const canvas of document.querySelectorAll('canvas')) {
          const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
          gl?.getExtension('WEBGL_lose_context')?.loseContext();
        }
      }
      if (data.type === 'msu:seek' && typeof data.time === 'number' && Number.isFinite(data.time)) {
        void transportRef.current.seek(data.time);
      }
    };
    // webglcontextlost doesn't bubble: listen in the capture phase for any canvas on the page
    const onContextLost = () => {
      if (!released) post({ type: 'msu:contextLost' });
    };
    const stopContextWatch = host ? sharedRendererHost.onContextLost(onContextLost) : null;
    window.addEventListener('message', onMessage);
    if (!host) window.addEventListener('webglcontextlost', onContextLost, true);
    return () => {
      clearInterval(pacing);
      clearInterval(fpsReport);
      clearInterval(audioRetry);
      stopContextWatch?.();
      if (host) {
        host.onPicture = null;
        host.pictureFps = 0;
      } else {
        onFrameRendered(null);
        setRenderFrameRateCap(MAX_RENDER_FRAME_RATE);
      }
      window.removeEventListener('message', onMessage);
      window.removeEventListener('webglcontextlost', onContextLost, true);
    };
  }, [enabled, setSettings, tile]);

  // msu:live: how a TournamentAssistant live replay is going, while there is one
  useEffect(() => {
    if (!enabled || window.parent === window || live === null) return;
    const send = () => {
      const snapshot = liveRef.current?.snapshot();
      if (snapshot) post({ type: 'msu:live', ...snapshot });
    };
    send();
    const id = setInterval(send, 250);
    return () => clearInterval(id);
  }, [enabled, tile, live === null, live?.status, live?.streamId]);

  // tell the parent how playback is going (state changes, plus the time at most 4 times a second)
  const lastSent = useRef({ at: 0, key: '' });
  const endedSent = useRef(false);
  useEffect(() => {
    if (!enabled || window.parent === window) return;
    const { playing, ended, time, duration } = transport;
    const key = `${playing}|${ended}|${loaded}|${Math.round(duration)}`;
    const now = performance.now();
    if (key === lastSent.current.key && now - lastSent.current.at < 250) return;
    lastSent.current = { at: now, key };
    post({ type: 'msu:state', playing, ended, time, duration, loaded, token: shownToken.current });
    if (ended && !endedSent.current) {
      endedSent.current = true;
      post({ type: 'msu:ended' });
    }
    if (!ended) endedSent.current = false;
  }, [enabled, loaded, transport.playing, transport.ended, transport.time, transport.duration, shownToken.current]);
}
