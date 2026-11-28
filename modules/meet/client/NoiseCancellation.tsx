import { useSyncExternalStore } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { noiseAvailable, type NoisePreference, type ReplaceMicrophone } from "./call/noise";

export function NoiseCancellation({ preference, track, replace, busy, menu }: {
  preference: NoisePreference; track?: MediaStreamTrack; replace: ReplaceMicrophone; busy?: boolean; menu?: boolean;
}) {
  const t = useT();
  const state = useSyncExternalStore(preference.subscribe, preference.state);
  const supported = noiseAvailable(!!navigator.mediaDevices?.getSupportedConstraints?.().noiseSuppression, track);
  const checked = track ? track.getSettings?.().noiseSuppression === true : supported && state.preferred;
  return <div className="meet-noise">
    <label><input type="checkbox" role={menu ? "menuitemcheckbox" : undefined} checked={checked} disabled={!supported || busy || state.pending}
      onChange={event => void preference.set(event.target.checked, track, replace)}/>{t("meet.devices.noise")}</label>
    {!supported && <span>{t("meet.devices.noiseUnavailable")}</span>}
    {state.failed && <span role="status">{t("meet.devices.noiseRefused")}</span>}
  </div>;
}
