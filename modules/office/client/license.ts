import { routes } from "@open-workspace/core/api";
import { UNIVER_LICENSE } from "@open-workspace/core/license";

const buildLicense = import.meta.env?.VITE_UNIVER_LICENSE?.trim() || "";

/**
 * The Univer license the editors start with. A build that was given one of its own in VITE_UNIVER_LICENSE uses
 * that. Any other build falls back to the development license that comes with the repository, which Univer accepts on
 * localhost and 127.0.0.1 only.
 */
export const license: string = buildLicense || UNIVER_LICENSE;

let resolved: Promise<string> | undefined;

/** Clears the cached runtime browser license (used by tests). */
export function resetLicenseCache() {
  resolved = undefined;
}

/**
 * Resolves the browser license token for Univer editors. When the workspace server has a deployment license
 * configured (via host environment, `license.json`, or Admin), signed-in browsers receive that browser token at
 * runtime without rebuilding static assets, allowing LAN IPs (such as 192.168.x.x) and custom domains to run
 * licensed. The server licenseKey never leaves the server.
 */
export function resolveLicense(): Promise<string> {
  if (resolved) return resolved;
  const attempt = (async () => {
    if (typeof window === "undefined" || typeof fetch !== "function") return license;
    try {
      const response = await fetch(window.location.origin + routes.officeLicense, {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) {
        resolved = undefined;
        return license;
      }
      const body = (await response.json()) as { license?: unknown; source?: unknown };
      if (typeof body?.license !== "string" || !body.license.trim()) {
        resolved = undefined;
        return license;
      }
      // Keep an explicit build-time VITE_UNIVER_LICENSE when the server only has the bundled development license.
      if (buildLicense && body.source === "development") return buildLicense;
      return body.license.trim();
    } catch {
      resolved = undefined;
      return license;
    }
  })();
  resolved = attempt;
  return attempt;
}
