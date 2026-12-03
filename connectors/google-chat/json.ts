import type { PlatformCredentials } from "@open-workspace/core/chat-platform";

export const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    // What does not parse is not Google's answer.
  }
  return undefined;
}

/** A credential the installation has, or nothing while it was not entered. */
export const entered = (credentials: PlatformCredentials, name: string): string | undefined => {
  const value = credentials?.[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

/** A Google Cloud project's number: digits only. */
export const projectNumber = /^[0-9]{1,20}$/;
/** A Google Workspace customer ID as the Admin console shows it, such as `C01abcd23`. */
export const customerId = /^C[0-9A-Za-z]{4,20}$/;
/** The id Google Chat gives a person's Google Workspace domain (`User.domainId`), whose form Google does not document. */
export const domainId = /^[A-Za-z0-9_-]{1,64}$/;
/** A service account's address, which always ends in `.gserviceaccount.com`. */
export const serviceAccount = /^[a-z0-9][a-z0-9.-]*@[a-z0-9][a-z0-9.-]*\.gserviceaccount\.com$/;
/** Resource names of the Chat API this connector reads and builds requests from. */
export const spaceName = /^spaces\/[A-Za-z0-9_-]+$/;
export const userName = /^users\/[0-9]{1,40}$/;
export const within = (space: string, kind: "messages" | "threads", name: unknown): name is string =>
  spaceName.test(space) && typeof name === "string" && name.startsWith(space + "/" + kind + "/") && /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(name.slice(space.length + kind.length + 2));
