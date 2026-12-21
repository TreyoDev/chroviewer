import { useEffect, useRef, useState, type RefObject } from 'react';

import { useTranslations } from 'use-intl';

import type { SongClock } from '../../core/clock/song-clock';
import type { LightshowMode } from '../../core/lighting/basic-light';
import { hitScoreVisualizerForSettings } from '../../core/replay/replay-display';
import type { Replay } from '../../core/replay/types';
import { colorOverride, type ViewerSettings } from '../../core/viewer-settings';
import { resolveEnvironmentId } from '../../renderer/environment/environment-catalog';
import { EnvironmentLoadAborted } from '../../renderer/environment/environment-error';
import type { MapView } from '../../renderer/map-view';
import type { RendererLifecycle } from '../../renderer/renderer-lifecycle';
import { useTile } from './tile-context';
import type { ActiveSelection } from './viewer-types';

export interface ViewerHandle {
  view: MapView;
  lifecycle: Pick<RendererLifecycle, 'setRenderScale'>;
}

interface ViewerRendererOptions {
  activeSelectionRef: RefObject<ActiveSelection | null>;
  clockRef: RefObject<SongClock | null>;
  lightshowModeRef: RefObject<LightshowMode>;
  replayRef: RefObject<Replay | null>;
  settings: ViewerSettings;
  settingsRef: RefObject<ViewerSettings>;
  skipInitialMenuEnvironment: boolean;
  setError: (message: string) => void;
}

function isCurrentViewer(viewerRef: RefObject<ViewerHandle | null>, view: MapView) {
  return viewerRef.current?.view === view;
}

export function useViewerRenderer({
  activeSelectionRef,
  clockRef,
  lightshowModeRef,
  replayRef,
  settings,
  settingsRef,
  skipInitialMenuEnvironment,
  setError,
}: ViewerRendererOptions) {
  const t = useTranslations('viewer');
  const tile = useTile();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const orthoOverlayRef = useRef<HTMLButtonElement>(null);
  const viewerRef = useRef<ViewerHandle | null>(null);
  const initialEnvironmentLoadedRef = useRef(false);
  const [environmentLoading, setEnvironmentLoading] = useState(true);
  const [viewerReady, setViewerReady] = useState(false);

  useEffect(() => {
    const effect = new AbortController();
    let cleanup: (() => void) | null = null;

    async function initialize() {
      const [{ MapView }, { RendererLifecycle }, { TileLifecycle }] = await Promise.all([
        import('../../renderer/map-view'),
        import('../../renderer/renderer-lifecycle'),
        import('../../renderer/shared-renderer-host'),
      ]);
      const canvas = canvasRef.current;
      if (effect.signal.aborted || canvas === null) return;
      const active = activeSelectionRef.current;
      // MSU multiview: a tile is drawn by the page's shared renderer into its canvas's box
      const lifecycle = tile === null ? new RendererLifecycle() : new TileLifecycle(tile);
      lifecycle.attach(canvas);
      // the latest, not this effect's first render: a broadcast overlay's msu:settings often lands while this loads
      lifecycle.setRenderScale(settingsRef.current.renderScale);
      const finishInitialEnvironmentLoad = () => {
        if (initialEnvironmentLoadedRef.current) return;
        initialEnvironmentLoadedRef.current = true;
        setEnvironmentLoading(false);
      };
      const view = new MapView(
        { mirrorQuality: settings.graphicsQuality },
        finishInitialEnvironmentLoad,
        () => orthoOverlayRef.current,
      );
      lifecycle.setView(view);
      if (active === null && !skipInitialMenuEnvironment) {
        view.startMenuLightshow(Math.floor(Math.random() * 0x1_0000_0000));
      } else {
        view.setLightshowMode(active === null ? 'static' : lightshowModeRef.current);
      }
      view.setReplayCameraSettings(settings);
      view.setReplaySaberSettings(settingsRef.current);
      view.setScreenDisplacementEffects(settingsRef.current.screenDisplacementEffects);
      view.setFogEnabled(settingsRef.current.fog);
      view.setPreviewHitNotes(settingsRef.current.previewHitNotes);
      view.setPreviewHitLine(settingsRef.current.previewHitLine);
      view.setPreviewNotesLookAtPlayer(settingsRef.current.previewNotesLookAtPlayer);
      viewerRef.current = { view, lifecycle };
      setViewerReady(true);
      cleanup = () => {
        setViewerReady(false);
        viewerRef.current = null;
        view.dispose();
        lifecycle.dispose();
      };

      const initialLoad = !initialEnvironmentLoadedRef.current;
      if (initialLoad && skipInitialMenuEnvironment && active === null) {
        finishInitialEnvironmentLoad();
        return;
      }
      if (initialLoad) setEnvironmentLoading(true);
      const environmentResult = await view.setEnvironment(
        active?.environmentId ??
          resolveEnvironmentId(
            settingsRef.current.overrideEnvironment
              ? settingsRef.current.environmentOverrideId
              : 'BigMirrorEnvironment',
          ),
        active?.data.chromaEnvironment,
      );
      if (!isCurrentViewer(viewerRef, view)) return;
      if (environmentResult.isErr() && !EnvironmentLoadAborted.is(environmentResult.error)) {
        finishInitialEnvironmentLoad();
        const fallback = initialLoad ? t('errors.failedEnvironment') : t('errors.failedQualityRebuild');
        setError(`${fallback}: ${environmentResult.error.message}`);
      }

      function restoreActiveView(selection: ActiveSelection, clock: SongClock) {
        view.setMap(
          selection.data,
          colorOverride(settingsRef.current, selection.mapColorScheme, replayRef.current?.metadata),
        );
        view.setReplay(replayRef.current, hitScoreVisualizerForSettings(settingsRef.current, replayRef.current));
        view.setBeatSource(() => clock.currentBeat());
      }

      const clock = clockRef.current;
      if (active !== null && clock !== null) restoreActiveView(active, clock);
    }

    queueMicrotask(() => {
      void initialize();
    });

    return () => {
      effect.abort();
      cleanup?.();
      cleanup = null;
    };
  }, [settings.graphicsQuality]);

  return { canvasRef, environmentLoading, orthoOverlayRef, viewerReady, viewerRef };
}
