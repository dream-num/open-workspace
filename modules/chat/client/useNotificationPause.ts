import { useEffect, useReducer } from "react";

/** Update the bell at expiry, including after a sleeping tab regains focus. */
export function useNotificationPause(until: number | null | undefined) {
  const [, refresh] = useReducer(value => value + 1, 0);
  useEffect(() => {
    if (!until) return;
    const deadline = until;
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      else refresh();
    }
    check();
    window.addEventListener("focus", check);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", check); };
  }, [until]);
  return (until ?? 0) > Date.now();
}
