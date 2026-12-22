import { readFileSync } from 'node:fs';

import { describe, expect, test } from 'vite-plus/test';

import { readPlayBatch, writePlayBatch, type PlayBatch } from '../../core/replay/play';
import { addBatch, applyWaiting, playTime, type PlaySong } from './play-song';

const example = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../core/replay/play-examples/${name}`, import.meta.url)));
function read(name: string): PlayBatch {
  const batch = readPlayBatch(example(name));
  if (batch === null) throw new Error(`${name} was refused`);
  return batch;
}
function song(...batches: PlayBatch[]): PlaySong {
  let made: PlaySong | null = null;
  for (const batch of batches) made = addBatch(made, batch);
  if (made === null) throw new Error('no song');
  return made;
}
/** The examples are three pieces of a song; here they follow each other. */
const whole = () =>
  song(read('play.first.bin'), { ...read('play.middle.bin'), seq: 1 }, { ...read('play.last.bin'), seq: 2 });

describe('the batches of the One Fifteen mod', () => {
  test('every example reads as its .json says, and the bad ones are refused', () => {
    for (const name of ['first', 'middle', 'paused', 'last', 'new-section']) {
      const { poses: _, ...json } = JSON.parse(new TextDecoder().decode(example(`play.${name}.json`))) as PlayBatch;
      expect(read(`play.${name}.bin`), name).toMatchObject(json);
    }
    for (const name of ['cut-short', 'empty', 'half-a-pose', 'kind', 'no-begin']) {
      expect(readPlayBatch(example(`play.bad.${name}.bin`)), name).toBeNull();
    }
  });

  test('become a replay of the map and player they name', () => {
    const made = whole();
    const first = read('play.first.bin');
    const middle = read('play.middle.bin');
    applyWaiting(made);
    const { replay } = made;
    expect(replay.metadata).toMatchObject({
      levelId: 'custom_level_A1B2C3D4E5F60718293A4B5C6D7E8F9001122334',
      difficulty: 9,
      characteristic: 'Standard',
      initialHeight: 1.75,
      jumpDistance: 18.5,
    });
    expect(replay.metadata.leftSaberColor?.x).toBeCloseTo(0xa8 / 255);
    expect(replay.poses).toHaveLength(first.poses.length + middle.poses.length + 1);
    expect(replay.poses[0]?.head.position).toEqual({ x: 0, y: 1.72, z: 0.05 });
    expect(replay.notes).toHaveLength(first.notes.length + middle.notes.length);
    expect(replay.notes.map((n) => n.time)).toEqual(replay.notes.map((n) => n.time).sort((a, b) => a - b));
    expect(new Set(replay.notes.map((n) => n.eventType))).toEqual(new Set([1, 2, 3, 4]));
    const last = read('play.last.bin').numbers.at(-1);
    expect(replay.scores.at(-1)).toMatchObject({ score: last?.score, immediateMaxPossibleScore: last?.maxSoFar });
    expect(replay.energies.at(-1)?.energy).toBe(last?.energy);
    expect(made.end).toBe('clear');
  });

  test('a repeat, a hole and another run change nothing; the first batch of a new run begins a new song', () => {
    const first = read('play.first.bin');
    const middle = { ...read('play.middle.bin'), seq: 1 };
    const made = song(first, middle);
    expect(addBatch(made, first)).toBe(made);
    expect(addBatch(made, { ...middle, seq: 3 })).toBe(made);
    expect(addBatch(made, { ...middle, seq: 2, runId: 'another' })).toBe(made);
    expect(made).toMatchObject({ next: 2, to: middle.to });
    expect(made.waiting).toHaveLength(2);
    expect(addBatch(made, { ...first, runId: 'another' })).toMatchObject({ runId: 'another', next: 1 });
    expect(addBatch(null, middle)).toBeNull();
  });

  test('cuts that come late are put in by time', () => {
    const middle = read('play.middle.bin');
    const note = middle.notes[0];
    if (note === undefined) throw new Error('no note');
    const at = (seq: number, ...times: number[]) => ({
      ...middle,
      seq,
      notes: times.map((time) => ({ ...note, time })),
    });
    const made = song(read('play.first.bin'), at(1, 5, 6), at(2, 5.5, 4.9), at(3, 6));
    const { notes } = applyWaiting(made);
    const times = made.replay.notes.map((n) => n.time);
    expect(times.slice(-5)).toEqual([4.9, 5, 5.5, 6, 6]);
    expect(notes).toHaveLength(times.length);
  });
});

describe('what is on screen when', () => {
  /** A song that began at `startedAt` with data up to `to`. */
  const at = (startedAt: number, to: number, change: Partial<PlayBatch> = {}) =>
    song(
      { ...read('play.first.bin'), at: startedAt + 250, from: 0, to: 0.25 },
      { ...read('play.paused.bin'), seq: 1, at: startedAt + to * 1000, from: 0.25, to, ...change },
    );

  test('the same song time for everyone, whoever is behind with their data', () => {
    const zeroAt = 110_000;
    expect(playTime(at(100_000, 20), zeroAt, 125_000)).toEqual({ want: 15, limit: 18, late: false });
    expect(playTime(at(100_040, 9), zeroAt, 125_000)).toEqual({ want: 15, limit: 7, late: false });
    expect(playTime(at(100_000, 5), zeroAt, 105_000).want).toBe(-5);
  });

  test('up to the last moment once the song is over', () => {
    const made = at(100_000, 20, { last: true, end: { end: 'clear' } });
    expect(playTime(made, 110_000, 129_000)).toEqual({ want: 19, limit: 20, late: false });
  });

  test('a game that stood still: in step while the buffer covers it, else a little behind that player', () => {
    // five seconds into the song the game stood still for 4 s, then for 8 s
    expect(playTime(at(100_000, 10, { at: 114_000 }), 110_000, 116_000)).toMatchObject({ want: 6, late: false });
    const stood = playTime(at(100_000, 10, { at: 118_000 }), 110_000, 118_000);
    expect(stood).toEqual({ want: 6.5, limit: 8, late: true });
  });

  test('a speed modifier: song time runs faster than the clock', () => {
    const first = read('play.first.bin');
    if (first.begin === null) throw new Error('no begin');
    const made = song({ ...first, at: 101_000, from: 0, to: 1.2, begin: { ...first.begin, modifiers: ['NF', 'FS'] } });
    expect(made.rate).toBe(1.2);
    expect(made.startedAt).toBeCloseTo(100_000);
    expect(playTime(made, 110_000, 120_000).want).toBeCloseTo(12);
  });

  test('what is written reads back', () => {
    const batch = read('play.middle.bin');
    expect(writePlayBatch(batch)).toEqual(example('play.middle.bin'));
  });
});
