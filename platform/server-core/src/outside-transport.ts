import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { token } from "./module.ts";

export interface GuardedOutsideTransport {
  (request: { method: string; url: string; headers: Record<string, string>; body: string; timeoutMs: number }): Promise<PlatformResponse & { retryAfterMs?: number }>;
}

/** A single request to public HTTPS, with bounded request and response bodies and no redirect following. */
export const OUTSIDE_TRANSPORT = token<GuardedOutsideTransport>("workspace.outside-transport", "guarded public HTTPS transport");
