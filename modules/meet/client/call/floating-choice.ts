/*
 * When the call opens picture-in-picture by itself (RTC-066), the person's choice as Google Meet offers it in its
 * settings: never, when they switch tabs, when they share a window or a screen, or always. It is kept in this browser:
 * automatic picture-in-picture on a tab switch is a permission the browser grants this site, so the choice belongs
 * where that permission is. Google Meet opens it in both cases unless the person says otherwise.
 */

export const FLOATING_CHOICES = ["never", "tabs", "sharing", "always"] as const;
export type FloatingChoice = typeof FLOATING_CHOICES[number];

const KEY = "open-workspace:meet.pictureInPicture";
const listeners = new Set<() => void>();
let cached: FloatingChoice | undefined;

function read(): FloatingChoice {
  if (cached) return cached;
  let stored: string | null = null;
  try { stored = localStorage.getItem(KEY); } catch { /* Storage may be refused; the default holds. */ }
  cached = (FLOATING_CHOICES as readonly string[]).includes(stored ?? "") ? stored as FloatingChoice : "always";
  return cached;
}

export const floatingChoice = {
  get: read,
  set(choice: FloatingChoice) {
    cached = choice;
    try { localStorage.setItem(KEY, choice); } catch { /* Kept for this page only. */ }
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
};

/** Whether the choice opens picture-in-picture when the person switches tabs, or when they share. */
export const opensOnTabSwitch = (choice: FloatingChoice) => choice === "tabs" || choice === "always";
export const opensOnSharing = (choice: FloatingChoice) => choice === "sharing" || choice === "always";
