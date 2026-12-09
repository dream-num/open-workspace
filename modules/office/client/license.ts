import { routes } from "@open-workspace/core/api";
import { UNIVER_LICENSE } from "@open-workspace/core/license";

const buildLicense = import.meta.env?.VITE_UNIVER_LICENSE?.trim() || "";

/**
 * The Univer license the editors start with. A build that was given one of its own in VITE_UNIVER_LICENSE uses
 * that. Any other build falls back to the development license that comes with the repository, which Univer accepts on
 * localhost and 127.0.0.1 only.
 */
export const license: string = buildLicense || UNIVER_LICENSE;

let lastKnown: string = license;

/** Resets the offline fallback license (used by tests and after Admin updates the license). */
export function resetLicenseCache() {
  lastKnown = license;
}

/**
 * Resolves the active browser license token for Univer editors. Fetches live from the authenticated server route
 * on editor mount so zero-downtime Admin license updates and LAN IPs (192.168.x.x) take effect immediately
 * without rebuilding static assets or refreshing the page. Falls back to the last known or build-time token when
 * offline or standalone. The server licenseKey never leaves the server.
 */
export async function resolveLicense(): Promise<string> {
  if (typeof window === "undefined" || typeof fetch !== "function") return lastKnown;
  try {
    const response = await fetch(window.location.origin + routes.officeLicense, {
      credentials: "include",
      cache: "no-store",
    });
    if (!response.ok) return lastKnown;
    const body = (await response.json()) as { license?: unknown; source?: unknown };
    if (typeof body?.license !== "string" || !body.license.trim()) return lastKnown;
    // Keep an explicit build-time VITE_UNIVER_LICENSE when the server only runs the bundled development license.
    const next = buildLicense && body.source === "development" ? buildLicense : body.license.trim();
    lastKnown = next;
    return next;
  } catch {
    return lastKnown;
  }
}
