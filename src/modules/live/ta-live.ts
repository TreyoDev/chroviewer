// MSU: TournamentAssistant (TA) live replays.
//
// TA 1.4 streams each player's replay DATA while they play: anyone may open wss://<ta-host>:8676/live/u/<platformId>
// and gets binary protobuf ReplayStreamPacket frames (the latest `start` at once when the player is mid-song, then
// `chunk`s, then `end`; nothing at all between songs). TA's packet is a field-for-field subset of ScoreSaber Ludus'
// (TA's replay_stream.proto says so on purpose), so the frames decode with the Ludus schema this viewer already has
// and feed the same replay pipeline (live-replay.ts, live-replay-stream.ts). What is TA's own is in this file and in
// use-ta-live.ts: the socket (no handshake, no rooms), and the playback clock.
//
// The clock: several viewers of one match must show the same moment, so playback does not follow "whatever has
// arrived" (as the Ludus one does, with a buffer that grows by itself) but the server's clock. Every chunk carries
// the server time it passed through TA and the song time it reaches, so the player's song position at any server
// time is known; the viewer shows the position of a FIXED delay ago (taDelay, default 1 s) and steers its clock onto
// it with small speed changes (a seek when far off). Every viewer of every player of a match does the same sum from
// the same server stamps, so they agree with each other whenever they joined.
import { fromBinary } from '@bufbuild/protobuf';
import { Result } from 'better-result';

import { ReplayStreamPacketSchema } from './generated/proto/scoresaber/live/v1/replay_stream_pb';

export type TaLiveStatus =
  | 'connecting' // opening the socket
  | 'waiting' // connected; the player has not started a song (TA sends nothing until they do)
  | 'loading' // a song started: fetching the map
  | 'buffering' // map ready, waiting for replay data to play (start of a song, or the stream fell behind)
  | 'watching' // playing live
  | 'paused' // the player paused the game
  | 'ended' // the song is over (or was quit); the last frame stays up until the next song starts
  | 'reconnecting' // the socket dropped; trying again
  | 'error'; // the map could not be loaded (the next song is tried again)

export interface TaLiveTarget {
  /** As given (?taLive= or msu:load): what the overlay asked for, echoed back in msu:live. */
  source: string;
  /** The websocket to open. */
  url: string;
  playerId: string;
  /** How far behind the player's real position to play, in ms. */
  delayMs: number;
}

export const TA_LIVE_DEFAULT_DELAY_MS = 1000;
export const TA_LIVE_MIN_DELAY_MS = 150;
export const TA_LIVE_MAX_DELAY_MS = 15_000;

const platformId = '[A-Za-z0-9_.-]{1,128}';
const hostPort = '(?:[A-Za-z0-9.-]{1,253}|\\[[0-9A-Fa-f:]+\\])(?::\\d{1,5})?';
const directPattern = new RegExp(`^wss?://${hostPort}/live/u/(${platformId})$`);
const relayPattern = new RegExp(`^/ta-live/${hostPort}/u/(${platformId})$`);

/** True for a value ?taLive= accepts. */
export function isTaLiveSource(value: string) {
  return value.length <= 512 && (directPattern.test(value) || relayPattern.test(value));
}

/**
 * ?taLive= is either TA's own address (wss://host:8676/live/u/<platformId>, the browser connects straight to TA) or
 * this server's pass-through (/ta-live/host:8676/u/<platformId>, see src/server/ta-live-relay.ts).
 */
export function parseTaLiveTarget(source: string, delayMs: number | undefined, pageUrl: string): TaLiveTarget | null {
  if (source.length > 512) return null;
  const delay = Math.min(
    TA_LIVE_MAX_DELAY_MS,
    Math.max(TA_LIVE_MIN_DELAY_MS, Number.isFinite(delayMs) ? (delayMs ?? 0) : TA_LIVE_DEFAULT_DELAY_MS),
  );
  const direct = directPattern.exec(source);
  if (direct !== null) return { source, url: source, playerId: direct[1] ?? '', delayMs: delay };
  const relay = relayPattern.exec(source);
  if (relay === null || !URL.canParse(source, pageUrl)) return null;
  const url = new URL(source, pageUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return { source, url: url.toString(), playerId: relay[1] ?? '', delayMs: delay };
}

export function decodeTaReplayPacket(bytes: ArrayBuffer) {
  return Result.try(() => fromBinary(ReplayStreamPacketSchema, new Uint8Array(bytes)));
}

/** Local wall clock in ms that never steps backwards (Date.now() can, when the PC's clock is corrected). */
export function taLocalNowMs() {
  return performance.timeOrigin + performance.now();
}

interface TaSyncSample {
  /** When it arrived, local ms. */
  at: number;
  /** Song seconds the player would be at when the server clock reads `epochMs`, going by this chunk. */
  lead: number;
  /** Local clock minus server clock, going by this chunk (includes its network delay). */
  offsetMs: number;
  /** Which stretch between two pauses of the game it belongs to. */
  segment: number;
}

/** A chunk is stamped a little after the moment it describes, never before: the best sample is the earliest. */
const leadWindowMs = 10_000;
const offsetWindowMs = 60_000;

export interface TaSync {
  epochMs: number;
  samples: TaSyncSample[];
  /** Counts the game's un-pauses received so far. */
  segment: number;
}

export function createTaSync(): TaSync {
  return { epochMs: 0, samples: [], segment: 0 };
}

/**
 * MSU: a pause in the song's first second is TA's stream-sync hold (the worker starts every song paused and lets all
 * players go together). It is part of starting, not a break in the song: the song's start is taken from when the
 * game was let go, and a common start (msu:liveSync) still counts after it.
 */
export const TA_START_PAUSE_MAX_SECONDS = 1;
export function isTaStartPause(event: { timeSeconds: number }) {
  return event.timeSeconds < TA_START_PAUSE_MAX_SECONDS;
}

/** The game resumed after a pause: song time stood still, so earlier chunks no longer say where the song is. */
export function taSyncResumed(sync: TaSync) {
  sync.segment++;
}

export function addTaSyncSample(
  sync: TaSync,
  songTimeMs: number,
  serverTimeUnixMs: number,
  rate: number,
  localNowMs: number,
) {
  // a server that does not stamp its chunks: go by when they arrive instead
  const serverMs = serverTimeUnixMs > 0 ? serverTimeUnixMs : localNowMs;
  if (sync.epochMs === 0) sync.epochMs = serverMs;
  sync.samples.push({
    at: localNowMs,
    lead: songTimeMs / 1000 - (rate * (serverMs - sync.epochMs)) / 1000,
    offsetMs: localNowMs - serverMs,
    segment: sync.segment,
  });
  const oldest = localNowMs - offsetWindowMs;
  let drop = 0;
  while (drop < sync.samples.length && (sync.samples[drop]?.at ?? 0) < oldest) drop++;
  if (drop > 0) sync.samples.splice(0, drop);
}

/**
 * The song time to show now: where the player was `delayMs` ago. Null until a chunk of the current stretch of the
 * song is in. `segment` is the stretch playback is in (un-pauses it has played through).
 */
export function taTargetSongTime(
  sync: TaSync,
  segment: number,
  rate: number,
  delayMs: number,
  localNowMs: number,
  /** Show the song as if it had started at this server time (see taSongStartServerMs), not when it really did. */
  songStartServerMs: number | null = null,
) {
  const estimate = taSyncEstimate(sync, segment, localNowMs);
  if (estimate === null) return null;
  const serverNowMs = localNowMs - estimate.offsetMs;
  if (songStartServerMs !== null) return (rate * (serverNowMs - delayMs - songStartServerMs)) / 1000;
  return estimate.lead + (rate * (serverNowMs - delayMs - sync.epochMs)) / 1000;
}

/**
 * The server time at which this player's song was (or would have been) at 0. Players of one match start a few tens
 * or hundreds of ms apart; an overlay that wants every picture on the same beat reads this from each viewer and
 * gives them all the latest one (msu:liveSync), and each then shows its player at that common song time.
 */
export function taSongStartServerMs(sync: TaSync, segment: number, rate: number, localNowMs: number) {
  const estimate = taSyncEstimate(sync, segment, localNowMs);
  return estimate === null ? null : sync.epochMs - (estimate.lead * 1000) / rate;
}

function taSyncEstimate(sync: TaSync, segment: number, localNowMs: number) {
  let lead = Number.NEGATIVE_INFINITY;
  let offsetMs = Number.POSITIVE_INFINITY;
  const leadFrom = localNowMs - leadWindowMs;
  let newestLead: number | null = null;
  for (const sample of sync.samples) {
    if (sample.offsetMs < offsetMs) offsetMs = sample.offsetMs;
    if (sample.segment !== segment) continue;
    newestLead = sample.lead;
    if (sample.at >= leadFrom && sample.lead > lead) lead = sample.lead;
  }
  if (newestLead === null) return null;
  // nothing recent (the stream stalled): the last word is the best there is
  if (lead === Number.NEGATIVE_INFINITY) lead = newestLead;
  return { lead, offsetMs };
}

export interface TaSteer {
  /** Jump here (too far off to catch up smoothly, or not playing yet). */
  seek: number | null;
  /** Clock speed to run at. */
  rate: number;
}

const steerDeadband = 0.012;
const steerSeekBeyond = 0.3;
const steerMaxTrim = 0.04;

/** How to bring a playing clock at `current` onto `target`: within 300 ms by running up to 4 % fast or slow. */
export function steerTaClock(current: number, target: number, baseRate: number): TaSteer {
  const error = target - current;
  if (Math.abs(error) > steerSeekBeyond) return { seek: target, rate: baseRate };
  if (Math.abs(error) < steerDeadband) return { seek: null, rate: baseRate };
  const trim = Math.max(-steerMaxTrim, Math.min(steerMaxTrim, error * 0.5));
  // in 0.5 % steps: every change of speed is a (tiny) change of the music's pitch
  return { seek: null, rate: baseRate * (1 + Math.round(trim * 200) / 200) };
}
