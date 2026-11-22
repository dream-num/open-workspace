import { useEffect, useState } from "react";
import { groupAdminCapabilities, type AdministeredGroup } from "@open-workspace/core/group-administration";
import { callCapability } from "./capabilities";

/** Resolve only the signed-in person's explicit grants, when a menu or group console needs them. */
export function useAdministeredGroups(identity?: string, route = "") {
  const [result, setResult] = useState<{ identity: string; route: string; groups: AdministeredGroup[] }>();
  useEffect(() => {
    if (!identity) return;
    let current = true;
    let version = 0;
    const read = () => {
      const pass = ++version;
      void callCapability<AdministeredGroup[]>(groupAdminCapabilities.groups.id).then(
        (groups) => { if (current && pass === version) setResult({ identity, route, groups }); },
        () => { if (current && pass === version) setResult({ identity, route, groups: [] }); },
      );
    };
    read();
    window.addEventListener("focus", read);
    return () => { current = false; window.removeEventListener("focus", read); };
  }, [identity, route]);
  return result?.identity === identity && result?.route === route ? result : undefined;
}
