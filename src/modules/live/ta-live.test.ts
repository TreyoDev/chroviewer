import { describe, expect, it } from 'vite-plus/test';

import {
  addTaSyncSample,
  createTaSync,
  isTaLiveSource,
  parseTaLiveTarget,
  steerTaClock,
  taSongStartServerMs,
  taSyncResumed,
  taTargetSongTime,
} from './ta-live';

describe('TA live sources', () => {
  it("takes TA addresses and this server's pass-through, nothing else", () => {
    expect(isTaLiveSource('wss://server.tournamentassistant.net:8676/live/u/76561198059961776')).toBe(true);
    expect(isTaLiveSource('/ta-live/localhost:8676/u/76561198059961776')).toBe(true);
    expect(isTaLiveSource('https://example.com/live/u/1')).toBe(false);
    expect(isTaLiveSource('/ta-live/localhost:8676/u/a/b')).toBe(false);
    expect(isTaLiveSource('//evil.example/ta-live/x/u/1')).toBe(false);
  });

  it("turns the pass-through path into a websocket on the page's own origin", () => {
    const target = parseTaLiveTarget('/ta-live/ta:8676/u/42', undefined, 'http://127.0.0.3:4000/?hideUI=true');
    expect(target).toEqual({
      source: '/ta-live/ta:8676/u/42',
      url: 'ws://127.0.0.3:4000/ta-live/ta:8676/u/42',
      playerId: '42',
      delayMs: 1000,
    });
    expect(parseTaLiveTarget('wss://ta:8676/live/u/42', 5, 'http://x/')?.delayMs).toBe(150);
  });
});

describe('TA live clock', () => {
  // a player at song time (server - 1000 s), chunks every 100 ms, each arriving 5-40 ms late on a PC whose clock
  // is 2.5 s ahead of the server's
  function stream(sync = createTaSync(), from = 0, to = 50, late = (i: number) => 5 + ((i * 7) % 36)) {
    for (let i = from; i < to; i++) {
      const server = 1_000_000 + i * 100;
      addTaSyncSample(sync, server - 1_000_000, server, 1, server + 2500 + late(i));
    }
    return sync;
  }

  it('shows where the player was a fixed delay ago, whatever the clocks and the network do', () => {
    const sync = stream();
    const serverNow = 1_005_000;
    // local now = server now + 2500 (skew) + 5 (the least any chunk was late, which nobody can tell from skew)
    const target = taTargetSongTime(sync, 0, 1, 1000, serverNow + 2505);
    expect(target).toBeCloseTo(4.0, 3);
  });

  it('gives two viewers that joined at different times the same answer', () => {
    const early = stream(createTaSync(), 0, 50);
    const late = stream(createTaSync(), 30, 50);
    const now = 1_005_000 + 2505;
    expect(taTargetSongTime(late, 0, 1, 1000, now)).toBeCloseTo(taTargetSongTime(early, 0, 1, 1000, now) ?? 0, 3);
  });

  it('puts two players who started 80 ms apart on the same song time when given one start', () => {
    const first = stream();
    const second = createTaSync();
    for (let i = 0; i < 50; i++) {
      const server = 1_000_000 + i * 100;
      addTaSyncSample(second, server - 1_000_080, server, 1, server + 2505);
    }
    const now = 1_005_000 + 2505;
    const starts = [taSongStartServerMs(first, 0, 1, now) ?? 0, taSongStartServerMs(second, 0, 1, now) ?? 0];
    expect(starts[0]).toBeCloseTo(1_000_000, 3);
    expect(starts[1]).toBeCloseTo(1_000_080, 3);
    const common = Math.max(...starts);
    expect(taTargetSongTime(first, 0, 1, 1000, now, common)).toBeCloseTo(3.92, 3);
    expect(taTargetSongTime(second, 0, 1, 1000, now, common)).toBeCloseTo(3.92, 3);
  });

  it('waits for a chunk after the game was un-paused', () => {
    const sync = stream();
    taSyncResumed(sync);
    expect(taTargetSongTime(sync, 1, 1, 1000, 1_010_000)).toBeNull();
    expect(taTargetSongTime(sync, 0, 1, 1000, 1_005_000 + 2505)).toBeCloseTo(4.0, 3);
  });

  it('steers gently when close and jumps when far', () => {
    expect(steerTaClock(10, 10.005, 1)).toEqual({ seek: null, rate: 1 });
    expect(steerTaClock(10, 10.04, 1)).toEqual({ seek: null, rate: 1.02 });
    expect(steerTaClock(10, 9.9, 1).rate).toBeCloseTo(0.96, 6);
    expect(steerTaClock(10, 12, 1.2)).toEqual({ seek: 12, rate: 1.2 });
  });
});
