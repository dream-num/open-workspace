import { useSyncExternalStore } from "react";

/*
 * The form factor: which arrangement of the interface a screen gets. Univer does the same inside its editors: a
 * product registers its desktop interface or its mobile one, and each feature its desktop or its mobile part.
 * The workspace follows that rule. An app, a kind of file and an editor may register a mobile part beside the
 * desktop one (apps.ts); where none is registered, the desktop one is shown, so nothing is missing on a phone.
 *
 * The form factor follows the screen, and a person may fix it, as Google's mobile pages offer "Desktop version".
 * The choice is kept in the browser.
 */

export type FormFactor = "desktop" | "mobile";
export type FormFactorChoice = FormFactor | "auto";

const STORAGE_KEY = "open-workspace:form-factor";
/** A phone held either way: narrow, or short with a finger for a pointer. Tablets get the desktop arrangement, as Google's do. */
const PHONE = "(max-width: 599px), (pointer: coarse) and (max-height: 499px)";

const listeners = new Set<() => void>();
const media = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(PHONE) : undefined;
media?.addEventListener("change", () => notify());

function stored(): FormFactorChoice {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "desktop" || value === "mobile" ? value : "auto";
  } catch {
    return "auto";
  }
}

let choice: FormFactorChoice = stored();

function notify() {
  const current = formFactor();
  if (typeof document !== "undefined") document.documentElement.dataset.formFactor = current;
  for (const listener of listeners) listener();
}

/** The form factor in effect: the person's choice, or else what the screen is. */
export function formFactor(): FormFactor {
  if (choice !== "auto") return choice;
  return media?.matches ? "mobile" : "desktop";
}

export const formFactorChoice = () => choice;

/** Fixes the form factor, or with `auto` lets the screen decide again. */
export function setFormFactor(next: FormFactorChoice) {
  choice = next;
  try {
    if (next === "auto") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // A browser that keeps nothing still switches for this visit.
  }
  notify();
}

/** The form factor, for a component that draws differently by it and draws again when it changes. */
export function useFormFactor(): FormFactor {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, formFactor, () => "desktop");
}

// Stylesheets read the form factor from the root element: `:root[data-form-factor="mobile"]`.
if (typeof document !== "undefined") document.documentElement.dataset.formFactor = formFactor();
