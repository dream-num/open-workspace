import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";

export const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** A credential the installation has, or nothing while it was not entered. */
export const entered = (credentials: PlatformCredentials | undefined, name: string): string | undefined => {
  const value = credentials?.[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

export function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    // What does not parse is not a delivery or an answer.
  }
  return undefined;
}

/** One value for the name, whatever its case, or `false` when the header is repeated or malformed. */
export function header(headers: PlatformDelivery["headers"], name: string): string | undefined | false {
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (!matches.length) return undefined;
  if (matches.length !== 1) return false;
  const value = matches[0][1];
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.length === 1 && typeof value[0] === "string" ? value[0] : false;
}
