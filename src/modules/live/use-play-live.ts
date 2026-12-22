// MSU: live replays of players using the One Fifteen mod. The page around the viewer has the feed and hands over the
// player's batches as they come (broadcast-bridge.ts: msu:load with `play`, msu:batches, msu:playAt); this puts them on screen
// at the moment that page names, so every viewer of a match shows the same song time.
import { useCallback, useEffect, useRef, useState } from 'react';

import { readPlayBatch } from '../../core/replay/play';
import type { LiveExperienceOptions } from './live-types';
import { addBatch, applyWaiting, playTime, type PlaySong } from './play-song';

export type PlayLiveStatus = 'waiting' | 'loading' | 'buffering' | 'watching' | 'ended' | 'error';

export interface PlayLiveSnapshot {
  status: PlayLiveStatus;
  /** The run being shown ('' before there is one). */
  streamId: string;
  mapHash: string;
  songTime: number;
  /** The song time there is data up to. */
  latestSongTime: number;
  /** What should be on screen now: below 0 before the song. */
  targetSongTime: number | null;
  /** Server time (ms) the player's song began. */
  songStartServerMs: number;
  /** How far behind the player the picture is. */
  delayMs: number;
  /** The `zeroAt` it goes by. */
  zeroAt: number | null;
  at: number;
}

interface PlayLiveOptions extends Omit<LiveExperienceOptions, 'target' | 'transport'> {
  transport: LiveExperienceOptions['transport'] & {
    pause(): unknown;
    play(): unknown;
    setPlaybackRate(rate: number): void;
  };
}

const TICK_MS = 50;
const MAP_RETRY_MS = 5000;
/** After running dry: this much data (seconds) before it goes on, so that it does not stutter. */
const RESUME_S = 0.75;
/** Put right when it is this far off (seconds): all viewers go by the same clock, so normally never. */
const DRIFT_S = 0.04;
/** One that runs late on its own time (see playTime) is not held to the others: only kept from wandering off. */
const DRIFT_LATE_S = 0.75;

export function usePlayLive(options: PlayLiveOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState<PlayLiveStatus>('waiting');
  const [streamId, setStreamId] = useState('');
  const [hasPicture, setHasPicture] = useState(false);
  const runtime = useRef({
    active: false,
    song: null as PlaySong | null,
    /** The song whose map is in. */
    loaded: null as PlaySong | null,
    /** The song whose map is on its way. */
    loading: null as PlaySong | null,
    failedAt: 0,
    correctedAt: 0,
    zeroAt: null as number | null,
    /** Server clock less this one, ms. */
    clock: 0,
    status: 'waiting' as PlayLiveStatus,
  }).current;

  const say = useCallback(
    (next: PlayLiveStatus) => {
      runtime.status = next;
      setStatus(next);
      if (next === 'buffering' || next === 'watching') setHasPicture(true);
    },
    [runtime],
  );

  const loadMap = useCallback(
    async (song: PlaySong) => {
      runtime.loading = song;
      say('loading');
      const result = await optionsRef.current.loadLiveReplay(song.hash, song.replay);
      if (runtime.loading !== song) return;
      runtime.loading = null;
      if (result.isErr()) {
        runtime.failedAt = performance.now();
        say('error');
      } else runtime.loaded = song;
    },
    [runtime, say],
  );

  const tick = useCallback(() => {
    const { song } = runtime;
    if (!runtime.active || song === null) return;
    if (runtime.loaded !== song) {
      if (runtime.loading !== song && performance.now() - runtime.failedAt > MAP_RETRY_MS) void loadMap(song);
      return;
    }
    const { transport, selectedKey, appendReplayNoteEvents, appendReplayHeightEvents } = optionsRef.current;
    const clock = transport.clockRef.current;
    if (clock === null || selectedKey === '') return; // the scene is still being built
    if (clock.getRate() !== song.rate) transport.setPlaybackRate(song.rate);
    if (song.waiting.length > 0) {
      const { notes, heights } = applyWaiting(song);
      appendReplayHeightEvents(heights);
      appendReplayNoteEvents(notes);
    }

    const playing = clock.isPlaying();
    const hold = (next: PlayLiveStatus) => {
      if (playing) transport.pause();
      if (runtime.status !== next) say(next);
    };
    const shown = clock.currentTime();
    if (runtime.zeroAt === null) return hold('buffering');
    const { want, limit, late } = playTime(song, runtime.zeroAt, Date.now() + runtime.clock);
    const end = Math.min(song.to, clock.duration);
    if (want < 0) {
      if (shown > 0) transport.seek(0);
      return hold('buffering');
    }
    if (song.end !== null && want >= end) {
      if (Math.abs(shown - end) > DRIFT_S) transport.seek(Math.max(0, end - 0.001));
      return hold('ended');
    }
    // no data for it: the last picture stays, and it comes back in at the match's time, not where it stopped
    const dry = runtime.status === 'buffering' && song.end === null && shown > 0;
    if ((playing ? shown : want + (dry ? RESUME_S : 0)) > limit) return hold('buffering');
    const drift = Math.abs(shown - want);
    if (!playing) {
      transport.seek(want);
      transport.play();
      runtime.correctedAt = performance.now();
      say('watching');
    } else if (drift > (late ? DRIFT_LATE_S : DRIFT_S) && performance.now() - runtime.correctedAt > 1000) {
      runtime.correctedAt = performance.now();
      transport.seek(want);
    }
  }, [loadMap, runtime, say]);

  const reset = useCallback(
    (on: boolean) => {
      if (runtime.active || on) optionsRef.current.transport.pause();
      if (runtime.active && !on) optionsRef.current.transport.setPlaybackRate(1);
      Object.assign(runtime, {
        active: on,
        song: null,
        loaded: null,
        loading: null,
        failedAt: -MAP_RETRY_MS,
        zeroAt: null,
      });
      setActive(on);
      setStreamId('');
      setHasPicture(false);
      say('waiting');
    },
    [runtime, say],
  );
  /** Another player: whatever was on screen is not theirs. */
  const start = useCallback(() => reset(true), [reset]);
  const stop = useCallback(() => {
    if (runtime.active) reset(false);
  }, [reset, runtime]);

  const push = useCallback(
    (batches: Uint8Array[]) => {
      if (!runtime.active) return;
      const before = runtime.song;
      for (const bytes of batches) {
        const batch = readPlayBatch(bytes);
        if (batch !== null) runtime.song = addBatch(runtime.song, batch);
      }
      const { song } = runtime;
      if (song !== null && song !== before) {
        runtime.zeroAt = null; // the old song's
        runtime.failedAt = -MAP_RETRY_MS;
        applyWaiting(song); // all of it goes in with the map
        setStreamId(song.runId);
      }
      tick();
    },
    [runtime, tick],
  );

  const playAt = useCallback(
    (runId: string, zeroAt: number, clock: number) => {
      if (runtime.song?.runId !== runId) return;
      runtime.zeroAt = zeroAt;
      runtime.clock = clock;
    },
    [runtime],
  );

  const snapshot = useCallback((): PlayLiveSnapshot | null => {
    const { song, zeroAt } = runtime;
    if (!runtime.active) return null;
    const at = Date.now();
    const songTime = runtime.loaded === song ? (optionsRef.current.transport.clockRef.current?.currentTime() ?? 0) : 0;
    return {
      status: runtime.status,
      streamId: song?.runId ?? '',
      mapHash: song?.hash ?? '',
      songTime,
      latestSongTime: song?.to ?? 0,
      targetSongTime: song === null || zeroAt === null ? null : playTime(song, zeroAt, at + runtime.clock).want,
      songStartServerMs: song?.startedAt ?? 0,
      delayMs:
        song === null || zeroAt === null ? 0 : at + runtime.clock - song.startedAtNow - (songTime / song.rate) * 1000,
      zeroAt,
      at,
    };
  }, [runtime]);

  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(tick, TICK_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [active, tick]);

  return { active, hasPicture, playAt, push, snapshot, start, status, stop, streamId };
}
