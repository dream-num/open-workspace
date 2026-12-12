import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { nativeClient } from "../../modules/mail/server/providers/native.ts";

/**
 * Provides a deferred recipient on the native mail test domain (`defer@openworkspace.test`)
 * and inspects `/internal/v1/delivery` to confirm retry attempts were recorded.
 */
export async function deferredMail(_t: TestContext, origin: string, secret: string) {
  const domain = "openworkspace.test";
  const address = `defer@${domain}`;
  const client = nativeClient({ url: origin, secret });
  await client.ensureDomain(domain);
  const base = origin.replace(/\/+$/, "");
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${secret}`,
    "x-workspace-id": "default",
  };
  return {
    address,
    async attempts(): Promise<number> {
      const response = await fetch(`${base}/internal/v1/delivery?workspaceId=default`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200);
      const body = await response.json() as {
        items?: { recipients?: { recipient: string; status: string; tries?: number }[] }[];
      };
      let total = 0;
      for (const item of body.items ?? []) {
        for (const rec of item.recipients ?? []) {
          if (rec.recipient.toLowerCase() === address && rec.status === "retrying") {
            total += Math.max(1, rec.tries ?? 1);
          }
        }
      }
      return total;
    },
  };
}
