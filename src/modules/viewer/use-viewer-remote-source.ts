import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';

import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Result } from 'better-result';
import { useTranslations } from 'use-intl';

import { isBeatLeaderReplay } from '../../core/replay/parse-beatleader';
import { applyLegacyScoreSaberMetadata, isScoreSaberReplay } from '../../core/replay/parse-scoresaber';
import type { Replay } from '../../core/replay/types';
import { replayMapHash } from '../../core/replay/types';
import { applySharedViewerSettings } from '../../core/share-link';
import type { ViewerSettings } from '../../core/viewer-settings';
import { extractMapArchive, mapSourceFiles } from '../../sources/archive';
import {
  beatLeaderReference,
  fetchBeatLeaderLeaderboards,
  fetchBeatLeaderReplayFile,
  fetchBeatLeaderReplayMetadata,
} from '../../sources/beatleader/provider';
import { fetchBeatSaverHash, fetchBeatSaverMap } from '../../sources/beatsaver/provider';
import { requestArrayBuffer } from '../../sources/http';
import {
  fetchScoreSaberLeaderboards,
  fetchScoreSaberReplayFile,
  fetchScoreSaberReplayMetadata,
  lookupScoreSaber,
  scoreSaberReference,
} from '../../sources/scoresaber/provider';
import { isViewerSourceEnabled } from '../../sources/source-config';
import { SourceError } from '../../sources/source-error';
import type {
  BeatLeaderLeaderboard,
  DownloadProgress,
  MapLookup,
  MapSourceFile,
  ScoreSaberLeaderboard,
  SourceResult,
} from '../../sources/source-types';
import { sourceErrorMessage } from './source-error-message';
import type { LoadedSourceContext, PendingSharedView } from './use-viewer-file-source';
import { useTile } from './tile-context';
import { isRemoteSourceUrl } from './viewer-search';
import type { DifficultyRow, MapIdentity, ViewerSource, ViewerSourceLink } from './viewer-types';

type RemoteSourceCommand = { requestId: number } & (
  | { type: 'lookup'; lookup: MapLookup }
  | { type: 'input'; input: string; source: ViewerSource }
  | { type: 'shared-map'; mapSource: string }
  | { type: 'shared-replay'; replayUrl: string; mapHash?: string; beat?: number; autoplay?: boolean }
  | { type: 'shared-tarf'; tarfPath: string; beat?: number; autoplay?: boolean }
  | { type: 'shared-score'; scoreId: string; beat?: number; autoplay?: boolean }
  | { type: 'shared-beatleader'; scoreId: string; beat?: number; autoplay?: boolean }
);

export interface SourceDownload {
  kind: ViewerSource | 'replay';
  progress: DownloadProgress;
}

function sourceDownloadUrl(value: string) {
  return new URL(value).protocol === 'https:' ? `/api/source?${new URLSearchParams({ url: value }).toString()}` : value;
}

/** MSU: a file on another address of this same site (viewer1.example.com, example.com) is fetched from there, not through this server. */
export function isSameSite(value: string, hostname: string) {
  const site = (host: string) => host.split('.').slice(-2).join('.');
  const url = new URL(value);
  return url.protocol === 'https:' && /[a-z]$/i.test(url.hostname) && site(url.hostname) === site(hostname);
}

interface UseViewerRemoteSourceOptions {
  beginSourceRequest: () => number;
  isSourceRequestCurrent: (requestId: number) => boolean;
  mapIdentity: MapIdentity | null;
  loadSourceFiles: (
    requestId: number,
    files: MapSourceFile[],
    replay?: Replay | null,
    context?: LoadedSourceContext,
  ) => Promise<SourceResult<DifficultyRow[]>>;
  parseReplay: (data: ArrayBuffer, source?: SourceError['source']) => Promise<SourceResult<Replay>>;
  pendingSharedViewRef: RefObject<PendingSharedView | null>;
  setError: (message: string) => void;
  setSettings: Dispatch<SetStateAction<ViewerSettings>>;
  setSourceChoices: Dispatch<SetStateAction<MapLookup[]>>;
}

export function useViewerRemoteSource({
  beginSourceRequest,
  isSourceRequestCurrent,
  mapIdentity,
  loadSourceFiles,
  parseReplay,
  pendingSharedViewRef,
  setError,
  setSettings,
  setSourceChoices,
}: UseViewerRemoteSourceOptions) {
  const t = useTranslations('viewer');
  const sourceT = useTranslations('source');
  const navigateUrl = useNavigate({ from: '/' });
  // MSU multiview: the URL is every tile's, so a tile doesn't rewrite it to the replay it loaded
  const tile = useTile();
  const navigate: typeof navigateUrl = (options) => (tile === null ? navigateUrl(options) : Promise.resolve());
  const search = useSearch({ from: '/' });
  const [sourceInput, setSourceInput] = useState('');
  const [sourceDownload, setSourceDownload] = useState<SourceDownload | null>(null);

  function disabledSource(source: 'beatleader' | 'beatsaver' | 'scoresaber') {
    return Result.err(
      new SourceError({
        message: t('errors.sourceDisabled'),
        source,
        operation: 'validate-source-enabled',
      }),
    );
  }

  function downloadOptions(kind: SourceDownload['kind'], requestId: number) {
    if (isSourceRequestCurrent(requestId)) setSourceDownload({ kind, progress: null });
    return {
      onProgress: (progress: DownloadProgress) => {
        if (isSourceRequestCurrent(requestId)) setSourceDownload({ kind, progress });
      },
    };
  }

  async function loadLookupSource(requestId: number, lookup: MapLookup) {
    if (!isViewerSourceEnabled('beatsaver')) return disabledSource('beatsaver');
    return Result.gen(async function* () {
      const source = yield* Result.await(fetchBeatSaverHash(lookup.hash, downloadOptions('beatsaver', requestId)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      pendingSharedViewRef.current = {};
      yield* Result.await(
        loadSourceFiles(requestId, source.files, null, { identity: { key: source.key, hash: source.hash } }),
      );
      return Result.ok(undefined);
    });
  }

  async function loadScoreSaberScore(
    requestId: number,
    scoreId: string,
    pending: { beat?: number; autoplay?: boolean } = {},
  ) {
    if (!isViewerSourceEnabled('scoresaber')) return disabledSource('scoresaber');
    return Result.gen(async function* () {
      const metadataPromise = fetchScoreSaberReplayMetadata(scoreId, downloadOptions('scoresaber', requestId));
      const initialReplayPromise = fetchScoreSaberReplayFile(scoreId, downloadOptions('scoresaber', requestId));
      const source = yield* Result.await(metadataPromise);
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const replayFilePromise =
        source.scoreId === scoreId
          ? initialReplayPromise
          : fetchScoreSaberReplayFile(source.scoreId, downloadOptions('scoresaber', requestId));
      const [replayResult, mapResult] = await Promise.all([
        replayFilePromise.then((result) =>
          result.isErr() ? Result.err(result.error) : parseReplay(result.value, 'scoresaber'),
        ),
        fetchBeatSaverHash(source.hash, downloadOptions('beatsaver', requestId)),
      ]);
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const replay = yield* replayResult;
      const map = yield* mapResult;
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      applyLegacyScoreSaberMetadata(replay, source);
      const replayHash = replayMapHash(replay);
      if (replayHash?.toLowerCase() !== source.hash.toLowerCase()) {
        return Result.err(
          new SourceError({
            message: t('errors.replayMapMismatch'),
            source: 'scoresaber',
            operation: 'validate-replay-map',
          }),
        );
      }
      if (
        replay.metadata.difficulty !== source.difficulty ||
        replay.metadata.characteristic.toLowerCase() !== source.characteristic.toLowerCase()
      ) {
        return Result.err(
          new SourceError({
            message: t('errors.replayDifficultyMismatch'),
            source: 'scoresaber',
            operation: 'validate-replay-difficulty',
          }),
        );
      }
      pendingSharedViewRef.current = pending;
      yield* Result.await(
        loadSourceFiles(requestId, map.files, replay, {
          identity: { key: map.key, hash: map.hash },
          scoreId: source.scoreId,
          player: source.player,
        }),
      );
      return Result.ok(undefined);
    });
  }

  async function loadBeatLeaderScore(
    requestId: number,
    scoreId: string,
    pending: { beat?: number; autoplay?: boolean } = {},
  ) {
    if (!isViewerSourceEnabled('beatleader')) return disabledSource('beatleader');
    return Result.gen(async function* () {
      const metadataPromise = fetchBeatLeaderReplayMetadata(scoreId, downloadOptions('beatleader', requestId));
      const source = yield* Result.await(metadataPromise);
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const replayFilePromise = fetchBeatLeaderReplayFile(source.replayUrl, downloadOptions('beatleader', requestId));
      const [replayResult, mapResult] = await Promise.all([
        replayFilePromise.then((result) =>
          result.isErr() ? Result.err(result.error) : parseReplay(result.value, 'beatleader'),
        ),
        fetchBeatSaverHash(source.hash, downloadOptions('beatsaver', requestId)),
      ]);
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const replay = yield* replayResult;
      const map = yield* mapResult;
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);

      const replayHash = replayMapHash(replay);
      if (replayHash?.toLowerCase() !== source.hash.toLowerCase()) {
        return Result.err(
          new SourceError({
            message: t('errors.beatleaderReplayMapMismatch'),
            source: 'beatleader',
            operation: 'validate-replay-map',
          }),
        );
      }

      pendingSharedViewRef.current = pending;
      yield* Result.await(
        loadSourceFiles(requestId, map.files, replay, {
          identity: { key: map.key, hash: map.hash },
          scoreIdBL: source.scoreId,
          player: source.player,
        }),
      );
      return Result.ok(undefined);
    });
  }

  async function loadReplayData(
    requestId: number,
    data: ArrayBuffer,
    pending: { beat?: number; autoplay?: boolean } = {},
    sourceLink?: ViewerSourceLink,
    early?: { hash: string; map: ReturnType<typeof fetchBeatSaverHash> },
  ) {
    return Result.gen(async function* () {
      const replay = yield* Result.await(parseReplay(data));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      // MSU: a .tarf carries its own map, so it also plays for maps BeatSaver does not have (any more)
      if (replay.mapFiles !== undefined) {
        const files = yield* mapSourceFiles(replay.mapFiles);
        pendingSharedViewRef.current = pending;
        yield* Result.await(loadSourceFiles(requestId, files, replay, { sourceLink }));
        return Result.ok(undefined);
      }
      const hash = replayMapHash(replay);
      if (hash === null) {
        return Result.err(
          new SourceError({
            message: t('errors.replayMissingHash'),
            source: 'local',
            operation: 'validate-replay-map',
          }),
        );
      }
      // MSU: under way since before the replay was in, where the page said which map it is of
      const started = early?.hash.toUpperCase() === hash.toUpperCase() ? await early.map : null;
      const map = started?.isOk()
        ? started.value
        : yield* Result.await(fetchBeatSaverHash(hash, downloadOptions('beatsaver', requestId)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      pendingSharedViewRef.current = pending;
      yield* Result.await(
        loadSourceFiles(requestId, map.files, replay, {
          identity: { key: map.key, hash: map.hash },
          sourceLink,
        }),
      );
      return Result.ok(undefined);
    });
  }

  async function loadReplayUrl(
    requestId: number,
    replayUrl: string,
    pending: { beat?: number; autoplay?: boolean } = {},
    direct = false,
    mapHash?: string,
  ) {
    const early = mapHash === undefined ? undefined : { hash: mapHash, map: fetchBeatSaverHash(mapHash) };
    const options = {
      source: 'local' as const,
      label: 'Replay',
      operation: 'download-replay',
      ...downloadOptions('replay', requestId),
    };
    return Result.gen(async function* () {
      const near =
        !direct && isSameSite(replayUrl, window.location.hostname) ? await requestArrayBuffer(replayUrl, options) : null;
      const data = near?.isOk()
        ? near.value
        : yield* Result.await(requestArrayBuffer(direct ? replayUrl : sourceDownloadUrl(replayUrl), options));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      yield* Result.await(loadReplayData(requestId, data, pending, { type: 'replay', url: replayUrl }, early));
      return Result.ok(undefined);
    });
  }

  async function loadMapUrl(requestId: number, mapUrl: string) {
    return Result.gen(async function* () {
      const data = yield* Result.await(
        requestArrayBuffer(sourceDownloadUrl(mapUrl), {
          source: 'local',
          label: 'Map',
          operation: 'download-map',
          ...downloadOptions('link', requestId),
        }),
      );
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const files = yield* Result.await(extractMapArchive(new Uint8Array(data)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      yield* Result.await(loadSourceFiles(requestId, files, null, { sourceLink: { type: 'map', url: mapUrl } }));
      return Result.ok(undefined);
    });
  }

  async function loadSharedMap(requestId: number, mapSource: string) {
    if (!isViewerSourceEnabled('beatsaver')) return disabledSource('beatsaver');
    if (isRemoteSourceUrl(mapSource)) return loadMapUrl(requestId, mapSource);
    return Result.gen(async function* () {
      const source = yield* Result.await(fetchBeatSaverMap(mapSource, downloadOptions('beatsaver', requestId)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      yield* Result.await(
        loadSourceFiles(requestId, source.files, null, { identity: { key: source.key, hash: source.hash } }),
      );
      return Result.ok(undefined);
    });
  }

  async function loadLink(requestId: number, link: string) {
    const linkUrl = link.trim();
    if (!isRemoteSourceUrl(linkUrl)) {
      return Result.err(
        new SourceError({
          message: sourceT('invalidLink'),
          source: 'local',
          operation: 'parse-link',
        }),
      );
    }
    return Result.gen(async function* () {
      const pathname = new URL(linkUrl).pathname.toLowerCase();
      const replayByName = pathname.endsWith('.dat') || pathname.endsWith('.bsor');
      const data = yield* Result.await(
        requestArrayBuffer(sourceDownloadUrl(linkUrl), {
          source: 'local',
          label: 'Link',
          operation: 'download-link',
          ...downloadOptions(replayByName ? 'replay' : 'link', requestId),
        }),
      );
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      const bytes = new Uint8Array(data);
      if (isScoreSaberReplay(bytes) || isBeatLeaderReplay(bytes)) {
        yield* Result.await(loadReplayData(requestId, data, {}, { type: 'replay', url: linkUrl }));
        if (isSourceRequestCurrent(requestId)) {
          await navigate({ to: '/', search: { replayUrl: linkUrl }, replace: true });
        }
        return Result.ok(undefined);
      }
      const files = yield* Result.await(extractMapArchive(new Uint8Array(data)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      pendingSharedViewRef.current = {};
      yield* Result.await(loadSourceFiles(requestId, files, null, { sourceLink: { type: 'map', url: linkUrl } }));
      if (isSourceRequestCurrent(requestId)) await navigate({ to: '/', search: { map: linkUrl }, replace: true });
      return Result.ok(undefined);
    });
  }

  async function loadSourceInput(requestId: number, input: string, sourceType: ViewerSource) {
    if (sourceType !== 'link' && !isViewerSourceEnabled(sourceType)) return disabledSource(sourceType);
    return Result.gen(async function* () {
      if (sourceType === 'link') {
        yield* Result.await(loadLink(requestId, input));
        return Result.ok(undefined);
      }
      if (sourceType === 'scoresaber') {
        const scoreId = input.trim();
        if (!/^\d+$/.test(scoreId)) {
          return Result.err(
            new SourceError({
              message: sourceT('invalidScoreId'),
              source: 'scoresaber',
              operation: 'parse-score-id',
            }),
          );
        }
        yield* Result.await(loadScoreSaberScore(requestId, scoreId));
        return Result.ok(undefined);
      }
      if (sourceType === 'beatleader') {
        const scoreId = input.trim();
        if (!/^\d+$/.test(scoreId)) {
          return Result.err(
            new SourceError({
              message: sourceT('invalidBeatLeaderScoreId'),
              source: 'beatleader',
              operation: 'parse-score-id',
            }),
          );
        }
        yield* Result.await(loadBeatLeaderScore(requestId, scoreId));
        return Result.ok(undefined);
      }
      const scoreSaber = isViewerSourceEnabled('scoresaber') ? scoreSaberReference(input) : null;
      if (scoreSaber?.kind === 'score') {
        yield* Result.await(loadScoreSaberScore(requestId, scoreSaber.id));
        return Result.ok(undefined);
      }
      if (scoreSaber !== null) {
        const choices = yield* Result.await(lookupScoreSaber(input));
        if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
        if (choices.length !== 1 || choices[0] === undefined) {
          setSourceChoices(choices);
          return Result.ok(undefined);
        }
        yield* Result.await(loadLookupSource(requestId, choices[0]));
        return Result.ok(undefined);
      }
      const beatLeader = isViewerSourceEnabled('beatleader') ? beatLeaderReference(input) : null;
      if (beatLeader?.kind === 'score') {
        yield* Result.await(loadBeatLeaderScore(requestId, beatLeader.id));
        return Result.ok(undefined);
      }
      const source = yield* Result.await(fetchBeatSaverMap(input, downloadOptions('beatsaver', requestId)));
      if (!isSourceRequestCurrent(requestId)) return Result.ok(undefined);
      pendingSharedViewRef.current = {};
      yield* Result.await(
        loadSourceFiles(requestId, source.files, null, { identity: { key: source.key, hash: source.hash } }),
      );
      if (isSourceRequestCurrent(requestId)) await navigate({ to: '/', search: { map: source.key }, replace: true });
      return Result.ok(undefined);
    });
  }

  async function runRemoteSourceCommand(command: RemoteSourceCommand) {
    switch (command.type) {
      case 'lookup':
        return loadLookupSource(command.requestId, command.lookup);
      case 'input':
        return loadSourceInput(command.requestId, command.input, command.source);
      case 'shared-map':
        return loadSharedMap(command.requestId, command.mapSource);
      case 'shared-replay':
        return loadReplayUrl(
          command.requestId,
          command.replayUrl,
          { beat: command.beat, autoplay: command.autoplay },
          false,
          command.mapHash,
        );
      case 'shared-tarf':
        return loadReplayUrl(
          command.requestId,
          command.tarfPath,
          { beat: command.beat, autoplay: command.autoplay },
          true,
        );
      case 'shared-score':
        return loadScoreSaberScore(command.requestId, command.scoreId, {
          beat: command.beat,
          autoplay: command.autoplay,
        });
      case 'shared-beatleader':
        return loadBeatLeaderScore(command.requestId, command.scoreId, {
          beat: command.beat,
          autoplay: command.autoplay,
        });
    }
  }

  const sourceMutation = useMutation({
    mutationFn: async (command: RemoteSourceCommand) => {
      const result = await runRemoteSourceCommand(command);
      if (result.isErr()) throw result.error;
    },
    onMutate: (command) => {
      if (isSourceRequestCurrent(command.requestId)) setError('');
    },
    onError: (error: SourceError, command) => {
      if (!isSourceRequestCurrent(command.requestId)) return;
      pendingSharedViewRef.current = null;
      setError(sourceErrorMessage(error, t('errors.failedSource'), t('errors.missingInfo')));
    },
    onSettled: (_data, _error, command) => {
      if (isSourceRequestCurrent(command.requestId)) setSourceDownload(null);
    },
  });

  const mapHash = mapIdentity?.hash;
  const { data: scoreSaberLeaderboards = [] } = useQuery({
    queryKey: ['scoresaber', 'leaderboards', mapHash],
    queryFn:
      mapHash === undefined || !isViewerSourceEnabled('scoresaber')
        ? skipToken
        : async ({ signal }): Promise<ScoreSaberLeaderboard[]> => {
            const result = await fetchScoreSaberLeaderboards(mapHash, { signal });
            if (result.isErr()) throw result.error;
            return result.value;
          },
  });

  const { data: beatLeaderLeaderboards = [] } = useQuery({
    queryKey: ['beatleader', 'leaderboards', mapHash],
    queryFn:
      mapHash === undefined || !isViewerSourceEnabled('beatleader')
        ? skipToken
        : async ({ signal }): Promise<BeatLeaderLeaderboard[]> => {
            const result = await fetchBeatLeaderLeaderboards(mapHash, { signal });
            if (result.isErr()) throw result.error;
            return result.value;
          },
  });

  function loadLookup(lookup: MapLookup) {
    const requestId = beginSourceRequest();
    pendingSharedViewRef.current = null;
    sourceMutation.mutate({ type: 'lookup', lookup, requestId });
  }

  function loadSource(source: ViewerSource) {
    const requestId = beginSourceRequest();
    pendingSharedViewRef.current = null;
    sourceMutation.mutate({ type: 'input', input: sourceInput, source, requestId });
  }

  useEffect(() => {
    if (search.replayUrl !== undefined) {
      const requestId = beginSourceRequest();
      const sharedSettings = search.settings;
      if (sharedSettings !== undefined) {
        setSettings((current) => applySharedViewerSettings(current, sharedSettings));
      }
      setSourceInput(search.replayUrl);
      sourceMutation.mutate({
        type: 'shared-replay',
        replayUrl: search.replayUrl,
        mapHash: search.mapHash,
        beat: search.beat,
        autoplay: search.autoplay,
        requestId,
      });
      return;
    }
    if (search.tarfPath !== undefined) {
      const requestId = beginSourceRequest();
      const sharedSettings = search.settings;
      if (sharedSettings !== undefined) {
        setSettings((current) => applySharedViewerSettings(current, sharedSettings));
      }
      setSourceInput(search.tarfPath);
      sourceMutation.mutate({
        type: 'shared-tarf',
        tarfPath: search.tarfPath,
        beat: search.beat,
        autoplay: search.autoplay,
        requestId,
      });
      return;
    }
    if (search.scoreId !== undefined) {
      const requestId = beginSourceRequest();
      const sharedSettings = search.settings;
      if (sharedSettings !== undefined) {
        setSettings((current) => applySharedViewerSettings(current, sharedSettings));
      }
      setSourceInput(`scoresaber:${search.scoreId}`);
      sourceMutation.mutate({
        type: 'shared-score',
        scoreId: search.scoreId,
        beat: search.beat,
        autoplay: search.autoplay,
        requestId,
      });
      return;
    }
    if (search.scoreIdBL !== undefined) {
      const requestId = beginSourceRequest();
      const sharedSettings = search.settings;
      if (sharedSettings !== undefined) {
        setSettings((current) => applySharedViewerSettings(current, sharedSettings));
      }
      setSourceInput(`beatleader:${search.scoreIdBL}`);
      sourceMutation.mutate({
        type: 'shared-beatleader',
        scoreId: search.scoreIdBL,
        beat: search.beat,
        autoplay: search.autoplay,
        requestId,
      });
      return;
    }
    if (search.map === undefined) return;
    const requestId = beginSourceRequest();
    const sharedSettings = search.settings;
    if (sharedSettings !== undefined) {
      setSettings((current) => applySharedViewerSettings(current, sharedSettings));
    }
    pendingSharedViewRef.current = {
      autoplay: search.autoplay,
      beat: search.beat,
    };
    setSourceInput(search.map);
    sourceMutation.mutate({ type: 'shared-map', mapSource: search.map, requestId });
  }, []);

  /**
   * MSU: load another replay into this page (same renderer and WebGL context), for an overlay that keeps a fixed set
   * of viewers and moves them between video holes instead of making a new page per replay.
   */
  function loadShared(link: { scoreIdBL?: string; scoreId?: string; replayUrl?: string; mapHash?: string }) {
    const requestId = beginSourceRequest();
    pendingSharedViewRef.current = null;
    if (link.scoreIdBL !== undefined) {
      setSourceInput(`beatleader:${link.scoreIdBL}`);
      sourceMutation.mutate({ type: 'shared-beatleader', scoreId: link.scoreIdBL, autoplay: false, requestId });
    } else if (link.scoreId !== undefined) {
      setSourceInput(`scoresaber:${link.scoreId}`);
      sourceMutation.mutate({ type: 'shared-score', scoreId: link.scoreId, autoplay: false, requestId });
    } else if (link.replayUrl !== undefined) {
      setSourceInput(link.replayUrl);
      sourceMutation.mutate({
        type: 'shared-replay',
        replayUrl: link.replayUrl,
        mapHash: link.mapHash,
        autoplay: false,
        requestId,
      });
    }
  }

  return {
    loadLookup,
    loadShared,
    loadSource,
    resolveReplayMap: fetchBeatSaverHash,
    scoreSaberLeaderboards,
    beatLeaderLeaderboards,
    sourceInput,
    sourceDownload,
    sourceLoading: sourceMutation.isPending && mapIdentity === null,
    setSourceInput,
  };
}
