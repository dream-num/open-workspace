export const TIMELINE_KEYS = "open-workspace.chat.timelines.";

// A pending encryption must not put the keys back after a sign-out or a workspace switch.
let active: string | null | undefined;
export function currentTimelineScope(scope: string) {
  return active === undefined || active === scope;
}

export function changeTimelineScope(scope: string | undefined) {
  if (active === (scope ?? null)) return [];
  const discard = new Set<string>();
  if (active) discard.add(active);
  active = scope ?? null;
  try {
    for (const name of Object.keys(sessionStorage)) {
      if (name.startsWith(TIMELINE_KEYS) && name !== TIMELINE_KEYS + scope) {
        sessionStorage.removeItem(name);
        discard.add(name.slice(TIMELINE_KEYS.length));
      }
    }
  } catch { /* Storage may be disabled. */ }
  return [...discard];
}
