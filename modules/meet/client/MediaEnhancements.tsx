import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { appearanceTouchUpLevels, type AppearanceTouchUp } from "@open-workspace/core/call-management";
import type { MediaPreferencesState } from "./call/enhancement";

/*
 * Studio microphone sound, appearance touch-up, and low-light video controls (BP27; S9).
 * Rendered in both the Green Room preview and the in-call Audio/Video settings menus.
 */

export function AudioEnhancementControl({
  prefs,
  onChange,
  busy,
  menu,
}: {
  prefs: MediaPreferencesState;
  onChange(patch: Partial<MediaPreferencesState>): void;
  busy?: boolean;
  menu?: boolean;
}) {
  const t = useT();
  return (
    <div className="meet-enhance-row">
      <label>
        <input
          type="checkbox"
          role={menu ? "menuitemcheckbox" : undefined}
          data-testid="studio-sound-toggle"
          checked={prefs.studioSound}
          disabled={busy}
          onChange={(event) => onChange({ studioSound: event.target.checked })}
        />
        <span>{t("meet.enhance.studioSound")}</span>
      </label>
    </div>
  );
}

export function VideoEnhancementControls({
  prefs,
  onChange,
  busy,
  menu,
}: {
  prefs: MediaPreferencesState;
  onChange(patch: Partial<MediaPreferencesState>): void;
  busy?: boolean;
  menu?: boolean;
}) {
  const t = useT();
  return (
    <div className="meet-enhance-group" data-testid="video-enhancements">
      <div className="meet-enhance-row">
        <label>
          <input
            type="checkbox"
            role={menu ? "menuitemcheckbox" : undefined}
            data-testid="lighting-adjustment-toggle"
            checked={prefs.lightingAdjustment}
            disabled={busy}
            onChange={(event) => onChange({ lightingAdjustment: event.target.checked })}
          />
          <span>{t("meet.enhance.lighting")}</span>
        </label>
      </div>
      <div className="meet-enhance-select">
        <label>
          <span>{t("meet.enhance.appearance")}</span>
          <SelectControl
            data-testid="appearance-touchup-select"
            aria-label={t("meet.enhance.appearance")}
            value={prefs.appearanceTouchUp}
            disabled={busy}
            onChange={(event) => onChange({ appearanceTouchUp: event.target.value as AppearanceTouchUp })}
          >
            {appearanceTouchUpLevels.map((level) => (
              <option key={level} value={level}>
                {t(`meet.enhance.appearance.${level}`)}
              </option>
            ))}
          </SelectControl>
        </label>
      </div>
    </div>
  );
}
