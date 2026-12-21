// MSU: a player's live replay from a TournamentAssistant server (see ta-live.ts for what and why).
// One socket per viewer, kept for the whole match: it is silent between songs, every song is a new stream on it
// (start, chunks, end), and the page is never reloaded in between.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { Result } from 'better-result';

import type { SongClock } from '../../core/clock/song-clock';
import type { Replay, ReplayHeightEvent, ReplayNoteEvent } from '../../core/replay/types';
import type { SourceResult } from '../../sources/source-types';
import { ReplayCompletion, type ReplayStreamPacket } from './generated/proto/scoresaber/live/v1/replay_stream_pb';
import { processPauseEvents } from './live-playback';
import { createLiveReplay, liveMapHash } from './live-replay';
import { applyLiveReplayChunk, applyLiveReplayEnd } from './live-replay-stream';
import {
  acceptLiveReplayPacket,
  createLiveRuntime,
  pruneLiveReplay,
  reconnectDelays,
  replayPacketTargetsPlayer,
  resetLiveStream,
} from './live-runtime';
import {
  addTaSyncSample,
  createTaSync,
  isTaStartPause,
  TA_START_PAUSE_MAX_SECONDS,
  decodeTaReplayPacket,
  steerTaClock,
  taLocalNowMs,
  taSongStartServerMs,
  taSyncResumed,
  taTargetSongTime,
  type TaLiveStatus,
  type TaLiveTarget,
} from './ta-live';

interface TaLiveTransport {
  clockRef: RefObject<SongClock | null>;
  pause(): unknown;
  play(): unknown;
  seek(time: number): void;
}

export interface TaLiveOptions {
  appendReplayHeightEvents: (events: ReplayHeightEvent[]) => void;
  appendReplayNoteEvents: (events: ReplayNoteEvent[]) => void;
  hasLiveMap: (hash: string) => boolean;
  loadLiveReplay: (hash: string, replay: Replay) => Promise<SourceResult<void>>;
  selectedKey: string;
  target: TaLiveTarget | null;
  transport: TaLiveTransport;
}

export type TaLiveCompletion = 'passed' | 'failed' | 'quit' | 'aborted' | 'unknown';

/** The player's own final numbers, from the stream's `end`. */
export interface TaLiveFinalScore {
  score: number;
  modifiedScore: number;
  maxScore: number;
  accuracy: number;
  combo: number;
  maxCombo: number;
  fullCombo: boolean;
  goodCuts: number;
  badCuts: number;
  missedNotes: number;
  bombHits: number;
  wallHits: number;
}

/** What msu:live carries (broadcast-bridge.ts). Times are song seconds unless they say ms. */
export interface TaLiveSnapshot {
  status: TaLiveStatus;
  /** The socket is open. */
  connected: boolean;
  /** Held by msu:pause. */
  held: boolean;
  source: string;
  playerId: string;
  /** The current (or last) song's stream; '' before the first one. A new id is a new song. */
  streamId: string;
  mapHash: string;
  /** 1, 3, 5, 7, 9 for Easy … ExpertPlus. */
  difficulty: number;
  characteristic: string;
  modifiers: string[];
  /** Date.now() when this was measured. */
  at: number;
  /** The song time on screen. */
  songTime: number;
  /** Where the player really is right now (estimated from the server's stamps); null when not known. */
  liveSongTime: number | null;
  /** The newest song time received. */
  latestSongTime: number;
  /**
   * Server time (unix ms) at which this player's song was at 0, as estimated; null when not known. For msu:liveSync:
   * give every viewer of a match the same one (the latest of theirs) and they all show the same song time.
   */
  songStartServerMs: number | null;
  /** The start given by msu:liveSync that this viewer is following, or null (its own player's real start). */
  syncedTo: number | null;
  /**
   * MSU: the song time the picture is aiming at now, on the common start when following one; negative while the
   * song's start has not reached the screen yet (-2: song time 0 is shown in 2 s). Null until a chunk is in.
   */
  targetSongTime: number | null;
  /** The delay asked for, and how far behind the player the picture really is. */
  delayMs: number;
  behindMs: number | null;
  /** Score, combo and accuracy at the moment on screen (they match the picture). */
  score: number;
  maxScore: number;
  accuracy: number;
  combo: number;
  /** The newest score received: ahead of the picture by the delay. */
  liveScore: number;
  completion: TaLiveCompletion | null;
  finalScore: TaLiveFinalScore | null;
}

interface TaLiveState {
  status: TaLiveStatus;
  connected: boolean;
  /** A song has been on screen since this target was set: until then there is nothing worth showing. */
  hasPicture: boolean;
  streamId: string;
}

const initialState: TaLiveState = { status: 'connecting', connected: false, hasPicture: false, streamId: '' };

const tickMs = 50;
/** A song is on and nothing arrives: the socket is probably dead without saying so. */
const silentStreamMs = 8000;
/**
 * msu:liveSync may move a picture this far from its player's real position, no further. Players of one match are
 * started together but their games take differently long to get into the song (a Quest next to a PC: seconds), and
 * the common start is the latest of them, so the early starters are shown this much further behind at most.
 */
// MSU: was 6 s. Players who are not started together in the room (2026-12-20: two pairs 10+ s apart) were then
// each shown at their own start, two pictures by two. The overlay holds the Match scene until all are lined up and
// the earlier starters are shown further behind (their replay is kept from the song's start), so a minute is fine.
const maxSyncShiftMs = 60_000;

function completionName(value: ReplayCompletion): TaLiveCompletion {
  if (value === ReplayCompletion.PASSED) return 'passed';
  if (value === ReplayCompletion.FAILED) return 'failed';
  if (value === ReplayCompletion.QUIT) return 'quit';
  if (value === ReplayCompletion.ABORTED) return 'aborted';
  return 'unknown';
}

function lastAt<T extends { time: number }>(events: T[], time: number) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event !== undefined && event.time <= time) return event;
  }
  return undefined;
}

export function useTaLive(options: TaLiveOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [state, setState] = useState<TaLiveState>(initialState);
  const snapshotRef = useRef<() => TaLiveSnapshot | null>(() => null);
  const heldRef = useRef(false);
  const syncRef = useRef<number | null>(null);
  const delayRef = useRef(0);
  delayRef.current = options.target?.delayMs ?? 0;
  const url = options.target?.url;

  useEffect(() => {
    const target = optionsRef.current.target;
    heldRef.current = false;
    syncRef.current = null;
    if (target === null) {
      snapshotRef.current = () => null;
      setState(initialState);
      return;
    }
    let disposed = false;
    const runtime = createLiveRuntime({ playerId: target.playerId });
    let sync = createTaSync();
    let status: TaLiveStatus = 'connecting';
    let connected = false;
    let hasPicture = false;
    let appliedRate = 1;
    let lastPacketAt = 0;
    let followedStart: number | null = null;
    /** The song time the picture is aiming at now (negative before the song's start reaches the screen). */
    let shownTarget: number | null = null;
    /** In TA's stream-sync hold at the song's start (see isTaStartPause): the start is not known yet. */
    let startHeld = false;
    /**
     * The player's song has got past its first second. Until then the start is not known either: the real games
     * (TA 1.5.0 PC, 2026-12-21 rig) record no pause event for the stream-sync hold, their song time just stands at 0
     * for as long as it lasts, and a start measured then is the hold's beginning, seconds too early.
     */
    let pastStart = false;
    let stream = { mapHash: '', difficulty: 0, characteristic: '', modifiers: [] as string[] };
    let completion: TaLiveCompletion | null = null;
    let finalScore: TaLiveFinalScore | null = null;
    setState(initialState);

    function publish() {
      const next = { status, connected, hasPicture, streamId: runtime.currentStreamId };
      setState((current) =>
        current.status === next.status &&
        current.connected === next.connected &&
        current.hasPicture === next.hasPicture &&
        current.streamId === next.streamId
          ? current
          : next,
      );
    }

    function setStatus(next: TaLiveStatus) {
      if (next === 'watching') hasPicture = true;
      status = next;
      publish();
    }

    function setConnected(next: boolean) {
      connected = next;
      // between songs the socket is all there is to report; during one, the song's own state says more
      if (status === 'connecting' || status === 'waiting' || status === 'reconnecting') {
        status = next ? 'waiting' : runtime.reconnectAttempt === 0 ? 'connecting' : 'reconnecting';
      }
      publish();
    }

    function clock() {
      return optionsRef.current.transport.clockRef.current;
    }

    function pausePlayback() {
      if (clock()?.isPlaying()) optionsRef.current.transport.pause();
    }

    function resumePlayback() {
      const current = clock();
      if (current === null) return false;
      if (!current.isPlaying()) optionsRef.current.transport.play();
      return current.isPlaying();
    }

    function seekPlayback(time: number) {
      optionsRef.current.transport.seek(Math.max(0, time));
    }

    const pauseActions = {
      pause: pausePlayback,
      resume: resumePlayback,
      seek: seekPlayback,
      updateStatus: setStatus,
    };

    /** The stretch of the song (between the game's pauses) that playback has reached. */
    function playedSegment() {
      let pendingResumes = 0;
      for (const pause of runtime.pendingPauseEvents) if (!pause.event.paused && !isTaStartPause(pause.event)) pendingResumes++;
      return sync.segment - pendingResumes;
    }

    function tick() {
      const current = clock();
      const replay = runtime.replay;
      if (replay === null || current === null || !runtime.mapLoaded || optionsRef.current.selectedKey === '') return;
      if (runtime.playbackClock !== current) {
        runtime.playbackClock = current;
        current.setRate(runtime.playbackRate);
        appliedRate = runtime.playbackRate;
      }
      if (heldRef.current) {
        pausePlayback();
        return;
      }
      const first = replay.poses[0]?.time;
      if (first === undefined) return;
      const now = current.currentTime();
      processPauseEvents(runtime, now, pauseActions);
      if (runtime.streamPaused) return;
      const segment = playedSegment();
      const localNow = taLocalNowMs();
      // a common start from msu:liveSync counts only for this song, and only until the player pauses: from then on
      // they are behind the others by the length of the pause, and a picture held to the common start would wait
      // for a moment of the song that never arrives in time. One far from the player's own start is a previous song's.
      const ownStart = taSongStartServerMs(sync, segment, runtime.playbackRate, localNow);
      const commonStart =
        segment === 0 && syncRef.current !== null && ownStart !== null && Math.abs(syncRef.current - ownStart) <= maxSyncShiftMs
          ? syncRef.current
          : null;
      followedStart = commonStart;
      const targetTime = taTargetSongTime(sync, segment, runtime.playbackRate, delayRef.current, localNow, commonStart);
      shownTarget = targetTime;
      if (targetTime === null) return;
      const latest = runtime.latestFrameTime;
      if (runtime.streamEnding) {
        const end = Math.min(current.duration, Math.max(runtime.latestSongTime, latest));
        if (targetTime >= end - 0.005) {
          pausePlayback();
          if (Math.abs(current.currentTime() - end) > 0.05) seekPlayback(end);
          setStatus('ended');
          return;
        }
      } else if (targetTime > latest) {
        // the picture caught up with what has arrived: wait there (the delay is fixed, it does not grow)
        pausePlayback();
        setStatus('buffering');
        return;
      }
      if (targetTime < first) {
        // joined mid-song: the stream starts at "now", which the picture only reaches after the delay
        pausePlayback();
        // MSU: or moved back to a common start further behind (msu:liveSync): wait on the first frame, not on a moment
        // of the song that is now still to come (rig: an 11.8 s frame was on air for 0.5 s before the song's start)
        if (current.currentTime() > first + 0.05) seekPlayback(first);
        if (status !== 'watching') setStatus('buffering');
        return;
      }
      if (targetTime >= current.duration - 0.03) {
        // the music is over (a replay can run a moment longer): hold the end until `end` comes
        pausePlayback();
        return;
      }
      if (!current.isPlaying()) {
        seekPlayback(targetTime);
        if (!resumePlayback()) return;
      } else {
        const steer = steerTaClock(now, targetTime, runtime.playbackRate);
        if (steer.seek !== null) seekPlayback(steer.seek);
        if (steer.rate !== appliedRate) {
          current.setRate(steer.rate);
          appliedRate = steer.rate;
        }
      }
      setStatus('watching');
      pruneLiveReplay(runtime, now);
    }

    function beginStream(packet: ReplayStreamPacket) {
      const start = packet.body.case === 'start' ? packet.body.value : undefined;
      if (start === undefined) return;
      // TA sends the song's `start` again to whoever (re)connects mid-song: the same stream goes on
      if (runtime.replay !== null && runtime.currentStreamId === packet.streamId) return;
      pausePlayback();
      resetLiveStream(runtime);
      sync = createTaSync();
      syncRef.current = null;
      startHeld = false;
      pastStart = false;
      shownTarget = null;
      completion = null;
      finalScore = null;
      runtime.currentStreamId = packet.streamId;
      const replay = createLiveReplay(start);
      runtime.replay = replay;
      runtime.playbackRate = replay.metadata.songSpeed && replay.metadata.songSpeed > 0 ? replay.metadata.songSpeed : 1;
      const hash = liveMapHash(start);
      stream = {
        mapHash: hash,
        difficulty: replay.metadata.difficulty,
        characteristic: replay.metadata.characteristic,
        modifiers: [...replay.metadata.modifiers],
      };
      if (!/^[0-9A-F]{40}$/.test(hash)) {
        setStatus('error');
        return;
      }
      setStatus('loading');
      void loadMap();

      async function loadMap() {
        const result = await optionsRef.current.loadLiveReplay(hash, replay);
        if (disposed || runtime.replay !== replay) return;
        if (result.isErr()) {
          console.warn('TA live: could not load the map', hash, result.error);
          setStatus('error');
          return;
        }
        runtime.mapLoaded = true;
        setStatus('buffering');
        tick();
      }
    }

    function handlePacket(packet: ReplayStreamPacket) {
      if (!replayPacketTargetsPlayer(packet, target?.playerId ?? '')) return;
      lastPacketAt = performance.now();
      if (packet.body.case === 'start') {
        beginStream(packet);
        return;
      }
      if (runtime.replay === null) return;
      if (packet.body.case === 'chunk') {
        if (!acceptLiveReplayPacket(runtime, packet)) return;
        const chunk = packet.body.value;
        for (const event of chunk.events?.pauseEvents ?? []) {
          if (!isTaStartPause(event)) {
            if (!event.paused) taSyncResumed(sync);
          } else if (event.paused) {
            startHeld = true;
          } else {
            // let go: song time stood still until now, so what was measured during the hold says nothing
            startHeld = false;
            sync = createTaSync();
          }
        }
        applyLiveReplayChunk(
          runtime,
          chunk,
          optionsRef.current.appendReplayNoteEvents,
          optionsRef.current.appendReplayHeightEvents,
        );
        if (chunk.cursor !== undefined) {
          // a hold with no pause event (see pastStart): what was measured in the first second says nothing
          if (!pastStart && Number(chunk.cursor.songTimeMs) >= TA_START_PAUSE_MAX_SECONDS * 1000) {
            pastStart = true;
            sync = createTaSync();
          }
          addTaSyncSample(
            sync,
            Number(chunk.cursor.songTimeMs),
            Number(chunk.cursor.serverTimeUnixMs),
            runtime.playbackRate,
            taLocalNowMs(),
          );
        }
        tick();
        return;
      }
      if (packet.body.case === 'end') {
        const end = packet.body.value;
        // an `end` closes the stream whatever its number (TA's mock client repeats the last chunk's)
        runtime.lastReplaySequence = 0n;
        if (applyLiveReplayEnd(runtime, packet) === 'ignored') return;
        completion = completionName(end.completion);
        const summary = end.score;
        finalScore =
          summary === undefined
            ? null
            : {
                score: summary.score,
                modifiedScore: summary.modifiedScore,
                maxScore: summary.maxScore,
                accuracy: summary.accuracy,
                combo: summary.combo,
                maxCombo: summary.maxCombo,
                fullCombo: summary.fullCombo,
                goodCuts: summary.goodCuts,
                badCuts: summary.badCuts,
                missedNotes: summary.missedNotes,
                bombHits: summary.bombHits,
                wallHits: summary.wallHits,
              };
        tick();
      }
    }

    function closeSocket() {
      const socket = runtime.socket;
      runtime.socket = null;
      if (socket === null) return;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
    }

    function scheduleReconnect() {
      if (disposed || runtime.reconnectId !== 0) return;
      closeSocket();
      const delay = reconnectDelays[Math.min(runtime.reconnectAttempt++, reconnectDelays.length - 1)] ?? 10_000;
      setConnected(false);
      runtime.reconnectId = window.setTimeout(() => {
        runtime.reconnectId = 0;
        connect();
      }, delay);
    }

    function connect() {
      if (disposed || target === null) return;
      const socketResult = Result.try(() => new WebSocket(target.url));
      if (socketResult.isErr()) {
        scheduleReconnect();
        return;
      }
      const socket = socketResult.value;
      socket.binaryType = 'arraybuffer';
      runtime.socket = socket;
      socket.onopen = () => {
        if (disposed || runtime.socket !== socket) return;
        runtime.reconnectAttempt = 0;
        lastPacketAt = performance.now();
        setConnected(true);
      };
      socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (disposed || runtime.socket !== socket || typeof event.data === 'string') return;
        const packet = decodeTaReplayPacket(event.data);
        if (packet.isOk()) handlePacket(packet.value);
      };
      socket.onclose = () => {
        if (disposed || runtime.socket !== socket) return;
        runtime.socket = null;
        scheduleReconnect();
      };
    }

    function watchSocket() {
      const active = runtime.replay !== null && !runtime.streamEnding && !runtime.streamPaused;
      if (!active || !connected || status === 'loading' || status === 'error') return;
      if (performance.now() - lastPacketAt > silentStreamMs) scheduleReconnect();
    }

    snapshotRef.current = () => {
      const replay = runtime.replay;
      const current = runtime.mapLoaded ? clock() : null;
      const songTime = current?.currentTime() ?? 0;
      const rate = runtime.playbackRate;
      const liveNow =
        replay === null || runtime.streamEnding || runtime.streamPaused
          ? null
          : taTargetSongTime(sync, sync.segment, rate, 0, taLocalNowMs());
      const score = replay === null ? undefined : lastAt(replay.scores, songTime);
      const maxScore = score?.immediateMaxPossibleScore ?? 0;
      return {
        status,
        connected,
        held: heldRef.current,
        source: target.source,
        playerId: target.playerId,
        streamId: runtime.currentStreamId,
        mapHash: stream.mapHash,
        difficulty: stream.difficulty,
        characteristic: stream.characteristic,
        modifiers: stream.modifiers,
        at: Date.now(),
        songTime,
        liveSongTime: liveNow,
        latestSongTime: Math.max(runtime.latestSongTime, runtime.latestFrameTime),
        songStartServerMs:
          replay === null || runtime.streamPaused || startHeld || !pastStart
            ? null
            : taSongStartServerMs(sync, sync.segment, rate, taLocalNowMs()),
        syncedTo: followedStart,
        targetSongTime: shownTarget,
        delayMs: delayRef.current,
        behindMs: liveNow === null || current === null ? null : ((liveNow - songTime) / rate) * 1000,
        score: score?.score ?? 0,
        maxScore,
        accuracy: maxScore > 0 ? (score?.score ?? 0) / maxScore : 0,
        combo: (replay === null ? undefined : lastAt(replay.combos, songTime))?.combo ?? 0,
        liveScore: replay?.scores.at(-1)?.score ?? 0,
        completion,
        finalScore,
      };
    };

    connect();
    const tickId = window.setInterval(tick, tickMs);
    const watchId = window.setInterval(watchSocket, 1000);
    return () => {
      disposed = true;
      window.clearInterval(tickId);
      window.clearInterval(watchId);
      window.clearTimeout(runtime.reconnectId);
      closeSocket();
      pausePlayback();
      // the clock is the next replay's too: leave it at normal speed
      if (appliedRate !== runtime.playbackRate) runtime.playbackClock?.setRate(runtime.playbackRate);
      snapshotRef.current = () => null;
    };
  }, [url]);

  /** msu:pause / msu:play: stop following the stream (the socket stays open), and pick it up again at "now". */
  const setHeld = useCallback((held: boolean) => {
    heldRef.current = held;
  }, []);
  /** msu:liveSync: show the song as if it had started at this server time (null: at the player's own start). */
  const setSongStart = useCallback((songStartServerMs: number | null) => {
    syncRef.current = songStartServerMs;
  }, []);
  const snapshot = useCallback(() => snapshotRef.current(), []);

  return { ...state, active: options.target !== null, setHeld, setSongStart, snapshot };
}

export type TaLive = ReturnType<typeof useTaLive>;
