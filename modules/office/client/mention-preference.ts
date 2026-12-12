import type { FUniver } from "@univerjs/core/facade";
import { callCapability } from "@open-workspace/client-core/capabilities";

interface Preference { quiet: boolean }
export interface MentionSetting extends Preference { saving?: boolean; failed?: boolean }

// The SDK pre-fills a mention on Reply without opening the picker. Share the current choice with that editor only.
const silent = new WeakMap<FUniver, boolean>();
export const quietReply = (api: FUniver) => silent.get(api) === true;

export function watchMentionSetting(api: FUniver, show: (setting: MentionSetting) => void) {
  let version = 0;
  let saving = false;
  const update = (setting: MentionSetting) => {
    silent.set(api, setting.quiet);
    show(setting);
  };
  async function refresh() {
    if (saving) return;
    const request = ++version;
    try {
      const { quiet } = await callCapability<Preference>("office.mention.preference.get", {});
      if (request === version) update({ quiet });
    } catch {
      // A missing preference must not send an unexpected notification.
      if (request === version) update({ quiet: true, failed: true });
    }
  }
  // Returning to an already open file picks up changes made in another tab.
  silent.set(api, true);
  void refresh();
  window.addEventListener("focus", refresh);
  return {
    async toggle() {
      if (saving) return;
      saving = true;
      const request = ++version;
      const quiet = !quietReply(api);
      update({ quiet, saving: true });
      try {
        await callCapability("office.mention.preference.set", { quiet });
        if (request === version) update({ quiet });
      } catch {
        if (request === version) update({ quiet: true, failed: true });
      } finally { saving = false; }
    },
    stop() {
      version++;
      silent.delete(api);
      window.removeEventListener("focus", refresh);
    },
  };
}
