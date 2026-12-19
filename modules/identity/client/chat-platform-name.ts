import type { useT } from "@open-workspace/client-core/i18n";

/** A connector without a catalog entry still has a stable platform id. */
export function platformName(t: ReturnType<typeof useT>, platform: string) {
  const key = `identity.platformName.${platform}`;
  const label = t(key);
  return label === key ? platform : label;
}
