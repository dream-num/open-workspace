import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { token } from "./module.ts";

/** A pinned private file already authorized for one connector upload. The complete contents must match this digest before any byte leaves the workspace. */
export interface OutsideUpload {
  bytes: AsyncIterable<Uint8Array>; size: number; sha256: string;
  /** Recheck current source and destination authority after verifying the bytes and before opening the outside request. */
  authorize?(): Promise<void>;
}

export interface GuardedOutsideTransport {
  (request: { method: string; url: string; headers: Record<string, string>; body: string; upload?: OutsideUpload; timeoutMs: number }): Promise<PlatformResponse & { retryAfterMs?: number }>;
}

/** A single request to public HTTPS, with bounded request and response bodies and no redirect following. */
export const OUTSIDE_TRANSPORT = token<GuardedOutsideTransport>("workspace.outside-transport", "guarded public HTTPS transport");
