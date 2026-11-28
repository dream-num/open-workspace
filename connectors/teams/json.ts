import type { PlatformCredentials } from "@open-workspace/core/chat-platform";

export const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    // What does not parse is not Microsoft's answer.
  }
  return undefined;
}

/** A credential the installation has, or nothing while it was not entered. */
export const entered = (credentials: PlatformCredentials, name: string): string | undefined => {
  const value = credentials?.[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};
