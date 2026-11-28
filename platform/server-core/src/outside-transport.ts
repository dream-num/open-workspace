import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { token } from "./module.ts";

/** A pinned private file already authorized for one connector upload. The wire is streamed and checked against this digest. */
export interface OutsideUpload {
  bytes: AsyncIterable<Uint8Array>; size: number; sha256: string;
}

export interface GuardedOutsideTransport {
  (request: { method: string; url: string; headers: Record<string, string>; body: string; upload?: OutsideUpload; timeoutMs: number }): Promise<PlatformResponse & { retryAfterMs?: number }>;
}

/** A single request to public HTTPS, with bounded request and response bodies and no redirect following. */
export const OUTSIDE_TRANSPORT = token<GuardedOutsideTransport>("workspace.outside-transport", "guarded public HTTPS transport");
