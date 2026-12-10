import { routes } from "@open-workspace/core/api";
import { UNIVER_LICENSE } from "@open-workspace/core/license";

const buildLicense = import.meta.env?.VITE_UNIVER_LICENSE?.trim() || "";

/**
 * The Univer license the editors start with. A build that was given one of its own in VITE_UNIVER_LICENSE uses
 * that. Any other build falls back to the development license that comes with the repository, which Univer accepts on
 * localhost and 127.0.0.1 only.
 */
export const license: string = buildLicense || UNIVER_LICENSE;

interface ActiveLicense { license: string; source?: unknown }
let lastKnown: ActiveLicense | undefined;

export function selectEditorLicense(active: ActiveLicense | undefined, configured: string, collaboration: boolean): string {
  if (!active) return configured || UNIVER_LICENSE;
  // The SDK signs collaboration ticket requests with the token of the server that issues the ticket.
  if (!collaboration && configured && active.source === "development") return configured;
  return active.license;
}

/** Resets the offline fallback license (used by tests and after Admin updates the license). */
export function resetLicenseCache() {
  lastKnown = undefined;
}

/**
 * Resolves the active browser license token for Univer editors. Fetches live from the authenticated server route
 * on editor mount so zero-downtime Admin license updates and LAN IPs (192.168.x.x) take effect immediately
 * without rebuilding static assets or refreshing the page. Falls back to the last known or build-time token when
 * offline or standalone. The server licenseKey never leaves the server.
 */
export async function resolveLicense(collaboration = false): Promise<string> {
  if (typeof window !== "undefined" && typeof fetch === "function") {
    try {
      const response = await fetch(window.location.origin + routes.officeLicense, { credentials: "include", cache: "no-store" });
      if (response.ok) {
        const body = (await response.json()) as { license?: unknown; source?: unknown };
        if (typeof body?.license === "string" && body.license.trim()) lastKnown = { license: body.license.trim(), source: body.source };
      }
    } catch { /* An offline editor can still use its last known license. */ }
  }
  return selectEditorLicense(lastKnown, buildLicense, collaboration);
}
