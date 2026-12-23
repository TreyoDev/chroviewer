// MSU: a player's song as the One Fifteen mod sends it (../../core/replay/play.ts), as a replay that grows. No React and
// no page in here: use-play-live.ts plays it.
import { difficultyRank } from '../../core/beatmap/info';
import type { PlayBatch, PlayBegin, PlayNote, PlayEnd, Place } from '../../core/replay/play';
import type { Replay, ReplayColor, ReplayHeightEvent, ReplayNoteEvent, ReplayTransform } from '../../core/replay/types';

/** A cut is only sent once its swing is over, up to a second after it: this close to the newest data notes are missing. */
export const BEHIND_DATA_S = 2;
/** A player who runs late is shown this far behind them (seconds), where the match's own time has no data yet. The
 *  overlay's server shows their score as far behind (server/sources/play-feed.ts, BEHIND_LATE_PLAYER_MS): change both. */
const BEHIND_LATE_PLAYER_S = 3.5;

export interface PlaySong {
  runId: string;
  /** Upper case. */
  hash: string;
  replay: Replay;
  /** Song seconds a second: a speed modifier changes it. */
  rate: number;
  /** The first batch not here yet. */
  next: number;
  /** The song time there is data up to. */
  to: number;
  end: PlayEnd['end'] | null;
  /** Server time (ms) of song time 0, from the first batch and from the newest: apart where the game stood still. */
  startedAt: number;
  startedAtNow: number;
  /** Came in but not in the replay yet: the map is still being loaded. */
  waiting: PlayBatch[];
}

const RATES: Record<string, number> = { SS: 0.85, FS: 1.2, SF: 1.5 };

function color(hex: string): ReplayColor {
  const part = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16) / 255;
  return { x: part(1), y: part(3), z: part(5), a: 1 };
}

const startOf = (batch: PlayBatch, rate: number) => batch.at - (batch.to / rate) * 1000;

function newSong(batch: PlayBatch, begin: PlayBegin): PlaySong {
  const hash = begin.hash.toUpperCase();
  const rate = RATES[begin.modifiers.find((name) => RATES[name] !== undefined) ?? ''] ?? 1;
  const startedAt = startOf(batch, rate);
  return {
    runId: batch.runId,
    hash,
    rate,
    next: 0,
    to: batch.from,
    end: null,
    startedAt,
    startedAtNow: startedAt,
    waiting: [],
    replay: {
      metadata: {
        version: 'One Fifteen',
        levelId: `custom_level_${hash}`,
        difficulty: Math.max(0, difficultyRank(begin.difficulty)),
        characteristic: begin.mode,
        environment: begin.environment,
        modifiers: [...begin.modifiers],
        noteSpawnOffset: 0,
        leftHanded: begin.leftHanded,
        initialHeight: begin.height > 0 ? begin.height : 1.7,
        roomRotation: 0,
        roomCenter: { x: 0, y: 0, z: 0 },
        failTime: 0,
        gameVersion: begin.mod.gameVersion,
        pluginVersion: begin.mod.version,
        platform: begin.mod.platform,
        hasPlaySettings: true,
        songSpeed: rate,
        jumpDistance: begin.jumpDistance,
        leftSaberColor: begin.colors === null ? undefined : color(begin.colors.left),
        rightSaberColor: begin.colors === null ? undefined : color(begin.colors.right),
      },
      poses: [],
      heights: [],
      notes: [],
      scores: [],
      combos: [],
      multipliers: [],
      energies: [],
      pauses: [],
      walls: [],
    },
  };
}

/** The song with this batch added (or the new song it begins). A repeat, or one that does not follow, changes nothing. */
export function addBatch(song: PlaySong | null, batch: PlayBatch): PlaySong | null {
  let current = song;
  if (batch.begin !== null && batch.runId !== song?.runId) current = newSong(batch, batch.begin);
  if (current === null || batch.runId !== current.runId || batch.seq !== current.next) return song;
  current.next++;
  current.to = batch.to;
  current.startedAtNow = startOf(batch, current.rate);
  if (batch.end !== null) current.end = batch.end.end;
  current.waiting.push(batch);
  return current;
}

const transform = ({ position: [x, y, z], rotation }: Place): ReplayTransform => ({
  position: { x, y, z },
  rotation: { x: rotation[0], y: rotation[1], z: rotation[2], w: rotation[3] },
});
const vector = (v: readonly [number, number, number] | undefined) =>
  v === undefined ? { x: 0, y: 0, z: 0 } : { x: v[0], y: v[1], z: v[2] };
const EVENT_TYPES = { good: 1, bad: 2, miss: 3, bomb: 4 } as const;

function noteEvent(note: PlayNote): ReplayNoteEvent {
  const cut = note.cut;
  return {
    noteId: {
      time: note.noteTime,
      lineLayer: note.lineLayer,
      lineIndex: note.lineIndex,
      colorType: note.colorType,
      cutDirection: note.cutDirection,
      gameplayType: note.gameplayType,
      scoringType: note.scoringType,
    },
    eventType: EVENT_TYPES[note.end],
    cutPoint: vector(cut?.point),
    cutNormal: vector(cut?.normal),
    saberDirection: vector(cut?.saberDirection),
    saberType: cut?.saberType ?? 0,
    directionOk: cut?.directionOk ?? false,
    saberSpeed: cut?.saberSpeed ?? 0,
    cutAngle: cut?.angle ?? 0,
    cutDistanceToCenter: cut?.distanceToCenter ?? 0,
    cutDirectionDeviation: cut?.directionDeviation ?? 0,
    beforeCutRating: cut?.before ?? 0,
    afterCutRating: cut?.after ?? 0,
    time: note.time,
    unityTimescale: 1,
    timeSyncTimescale: 1,
    timeDeviation: cut?.timeDeviation ?? 0,
  };
}

/** Notes come once their cut is final, so not quite in order; the scoring wants them by time. */
function insertByTime(notes: ReplayNoteEvent[], note: ReplayNoteEvent) {
  let at = notes.length;
  while (at > 0 && (notes[at - 1]?.time ?? 0) > note.time) at--;
  notes.splice(at, 0, note);
}

/** Puts what is waiting into the replay. What comes back is what the scene still has to be told. */
export function applyWaiting(song: PlaySong): { notes: ReplayNoteEvent[]; heights: ReplayHeightEvent[] } {
  const { replay } = song;
  const notes: ReplayNoteEvent[] = [];
  const heights: ReplayHeightEvent[] = [];
  for (const batch of song.waiting.splice(0)) {
    for (const pose of batch.poses) {
      replay.poses.push({
        time: pose.time,
        fps: batch.fps,
        head: transform(pose.head),
        leftHand: transform(pose.left),
        rightHand: transform(pose.right),
      });
    }
    for (const note of batch.notes) {
      const event = noteEvent(note);
      insertByTime(replay.notes, event);
      notes.push(event);
    }
    for (const now of batch.numbers) {
      const time = now.time;
      replay.scores.push({ time, score: now.score, immediateMaxPossibleScore: now.maxSoFar });
      replay.combos.push({ time, combo: now.combo });
      replay.multipliers.push({ time, multiplier: now.multiplier, nextMultiplierProgress: now.progress });
      replay.energies.push({ time, energy: now.energy });
    }
    for (const wall of batch.walls) {
      replay.walls.push({
        time: wall.time,
        exitTime: wall.time,
        energy: wall.energy,
        obstacleTime: wall.wallTime,
        obstacleDuration: wall.duration,
        lineIndex: wall.lineIndex,
        lineLayer: wall.lineLayer,
        width: wall.width,
        height: wall.height,
      });
    }
    heights.push(...batch.heights);
    if (batch.end?.end === 'fail') replay.metadata.failTime = batch.to;
  }
  replay.heights.push(...heights);
  return { notes, heights };
}

/**
 * What should be on screen `now` (server time, ms), when song time 0 of the match is at `zeroAt`: `want`, and how far
 * the data lets it go. Every player of a match gets the same `zeroAt`, so the same song time is on screen for all. One
 * who began long after the others, or whose game stood still, runs late for good; past what the buffer covers there
 * would never be data for the match's time again, so that one is shown a little behind their own.
 */
export function playTime(song: PlaySong, zeroAt: number, now: number) {
  const own = song.startedAtNow + BEHIND_LATE_PLAYER_S * 1000;
  const late = own > zeroAt;
  return {
    want: ((now - (late ? own : zeroAt)) / 1000) * song.rate,
    limit: song.end === null ? song.to - BEHIND_DATA_S : song.to,
    late,
  };
}
