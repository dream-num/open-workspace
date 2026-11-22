import { useEffect, useState } from "react";
import { groupAdminCapabilities, type AdministeredGroup } from "@open-workspace/core/group-administration";
import { callCapability } from "./capabilities";

/** Resolve only the signed-in person's explicit grants, when a menu or group console needs them. */
export function useAdministeredGroups(identity?: string) {
  const [result, setResult] = useState<{ identity: string; groups: AdministeredGroup[]; failed?: boolean }>();
  useEffect(() => {
    if (!identity) return;
    let current = true;
    void callCapability<AdministeredGroup[]>(groupAdminCapabilities.groups.id).then(
      (groups) => { if (current) setResult({ identity, groups }); },
      () => { if (current) setResult({ identity, groups: [], failed: true }); },
    );
    return () => { current = false; };
  }, [identity]);
  return result?.identity === identity ? result : undefined;
}
