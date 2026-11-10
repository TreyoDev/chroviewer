import { useFormatter, useTranslations } from 'use-intl';

import { DEFAULT_REPLAY_CAMERA_SETTINGS, type ViewerSettings } from '../../../core/viewer-settings';
import { SettingRow } from '../components/setting-row';
import { SettingSection } from '../components/setting-section';
import { SliderSetting } from '../components/slider-setting';
import { CameraResetButton, type CameraSettingsUpdate } from './camera-setting-controls';

import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

interface CameraTransformSettingsProps {
  onChange: (settings: ViewerSettings) => void;
  settings: ViewerSettings;
  update: CameraSettingsUpdate;
}

export function CameraTransformSettings({ onChange, settings, update }: CameraTransformSettingsProps) {
  const format = useFormatter();
  const t = useTranslations('settings.camera');

  function resetPosition() {
    onChange({
      ...settings,
      replayCameraXOffset: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraXOffset,
      replayCameraYOffset: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraYOffset,
      replayCameraDepthOffset: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraDepthOffset,
    });
  }

  function resetRotation() {
    onChange({
      ...settings,
      replayCameraXRotation: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraXRotation,
      replayCameraYRotation: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraYRotation,
      replayCameraZRotation: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraZRotation,
      replayCameraForceUpright: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraForceUpright,
      replayCameraLockPitch: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraLockPitch,
      replayCameraPitchUp: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraPitchUp,
      replayCameraPitchDown: DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraPitchDown,
      replayCameraPitchHold: 0,
    });
  }

  function formatMeters(value: number) {
    return format.number(value, {
      style: 'unit',
      unit: 'meter',
      unitDisplay: 'short',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function formatDegrees(value: number) {
    return format.number(value, {
      style: 'unit',
      unit: 'degree',
      unitDisplay: 'short',
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }

  return (
    <>
      <SettingSection title={t('positionOffset')} action={<CameraResetButton onClick={resetPosition} />}>
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraXOffset}
          id="replay-camera-x-offset"
          label={t('leftRight')}
          value={settings.replayCameraXOffset}
          minimum={-10}
          maximum={10}
          step={0.01}
          display={formatMeters}
          onChange={(replayCameraXOffset) => {
            update('replayCameraXOffset', replayCameraXOffset);
          }}
        />
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraYOffset}
          id="replay-camera-y-offset"
          label={t('upDown')}
          value={settings.replayCameraYOffset}
          minimum={-10}
          maximum={10}
          step={0.01}
          display={formatMeters}
          onChange={(replayCameraYOffset) => {
            update('replayCameraYOffset', replayCameraYOffset);
          }}
        />
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraDepthOffset}
          id="replay-camera-z-offset"
          label={t('forwardBack')}
          value={settings.replayCameraDepthOffset}
          minimum={-10}
          maximum={10}
          step={0.01}
          display={formatMeters}
          onChange={(replayCameraDepthOffset) => {
            update('replayCameraDepthOffset', replayCameraDepthOffset);
          }}
        />
      </SettingSection>
      <Separator />
      <SettingSection title={t('rotationOffset')} action={<CameraResetButton onClick={resetRotation} />}>
        <SettingRow label={t('forceUpright')}>
          <Switch
            checked={settings.replayCameraForceUpright}
            onCheckedChange={(replayCameraForceUpright) => {
              update('replayCameraForceUpright', replayCameraForceUpright);
            }}
          />
        </SettingRow>
        <SettingRow label={t('lockPitch')}>
          <Switch
            checked={settings.replayCameraLockPitch}
            onCheckedChange={(replayCameraLockPitch) => {
              update('replayCameraLockPitch', replayCameraLockPitch);
            }}
          />
        </SettingRow>
        {settings.replayCameraLockPitch && (
          <>
            <SliderSetting
              defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraPitchUp}
              id="replay-camera-pitch-up"
              label={t('pitchUp')}
              value={settings.replayCameraPitchUp}
              minimum={0}
              maximum={90}
              step={1}
              display={formatDegrees}
              onChange={(replayCameraPitchUp) => {
                update('replayCameraPitchUp', replayCameraPitchUp);
              }}
            />
            <SliderSetting
              defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraPitchDown}
              id="replay-camera-pitch-down"
              label={t('pitchDown')}
              value={settings.replayCameraPitchDown}
              minimum={0}
              maximum={90}
              step={1}
              display={formatDegrees}
              onChange={(replayCameraPitchDown) => {
                update('replayCameraPitchDown', replayCameraPitchDown);
              }}
            />
            <SettingRow label={t('pitchHold')}>
              <div style={{ display: 'flex', gap: 6 }}>
                {(
                  [
                    [1, t('pitchHoldUp')],
                    [-1, t('pitchHoldDown')],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={settings.replayCameraPitchHold === value}
                    style={{
                      padding: '2px 10px',
                      borderRadius: 6,
                      border: '1px solid currentColor',
                      opacity: settings.replayCameraPitchHold === value ? 1 : 0.6,
                      fontWeight: settings.replayCameraPitchHold === value ? 700 : 400,
                    }}
                    onClick={() => {
                      update('replayCameraPitchHold', settings.replayCameraPitchHold === value ? 0 : value);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </SettingRow>
          </>
        )}
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraXRotation}
          id="replay-camera-x-rotation"
          label={t('upDown')}
          value={settings.replayCameraXRotation}
          minimum={-180}
          maximum={180}
          step={0.1}
          display={formatDegrees}
          onChange={(replayCameraXRotation) => {
            update('replayCameraXRotation', replayCameraXRotation);
          }}
        />
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraYRotation}
          id="replay-camera-y-rotation"
          label={t('leftRight')}
          value={settings.replayCameraYRotation}
          minimum={-180}
          maximum={180}
          step={0.1}
          display={formatDegrees}
          onChange={(replayCameraYRotation) => {
            update('replayCameraYRotation', replayCameraYRotation);
          }}
        />
        <SliderSetting
          defaultValue={DEFAULT_REPLAY_CAMERA_SETTINGS.replayCameraZRotation}
          id="replay-camera-z-rotation"
          label={t('tiltLeftRight')}
          value={settings.replayCameraZRotation}
          minimum={-180}
          maximum={180}
          step={0.1}
          display={formatDegrees}
          onChange={(replayCameraZRotation) => {
            update('replayCameraZRotation', replayCameraZRotation);
          }}
        />
      </SettingSection>
    </>
  );
}
