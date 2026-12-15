import { useEffect, useState } from "react";

// An unavailable optional chunk must not take down the host. Retry on the next mount.
export function useComponent<T>(load: (() => Promise<T>) | undefined) {
  const [loaded, setLoaded] = useState<{ load: () => Promise<T>; component: T | null }>();
  useEffect(() => {
    if (!load) return;
    let live = true;
    void load().catch(() => null).then(component => {
      if (live) setLoaded({ load, component });
    });
    return () => { live = false; };
  }, [load]);
  if (!load) return null;
  return loaded?.load === load ? loaded.component : undefined;
}
