import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { ENCRYPTED_CONNECTION_REQUIRED, transportSettingKeys } from "@open-workspace/core/transport";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { sealedSecrets, sealer } from "@open-workspace/server-core/config/secrets";
import { createTransportPolicy, transportSettings } from "./transport.ts";

const req = (options: { encrypted?: boolean; remoteAddress?: string; proto?: string }): IncomingMessage =>
  ({
    socket: { encrypted: options.encrypted, remoteAddress: options.remoteAddress },
    headers: options.proto === undefined ? {} : { "x-forwarded-proto": options.proto },
  }) as unknown as IncomingMessage;

test("transport policy allows HTTP when off, refuses HTTP and untrusted proxy when on, and accepts TLS or trusted proxy", async () => {
  const repository = memoryConfig();
  const configuration = createConfiguration({ definitions: transportSettings, deployment: loadDeployment(transportSettings, {}), repository, secrets: sealedSecrets(repository, sealer(() => Buffer.alloc(32, 1))) });
  const policy = createTransportPolicy(configuration, ["10.0.0.1"]);

  // Off by default: plain HTTP passes.
  await policy.check("org-1", req({ remoteAddress: "203.0.113.5" }));

  // Turn on for org-1.
  await configuration.change(transportSettingKeys.requireEncrypted, "organization", { organization: "org-1" }, { value: true, expectedVersion: 0, actor: "admin" });

  // Plain HTTP refused with reason.
  await assert.rejects(
    () => policy.check("org-1", req({ remoteAddress: "10.0.0.1" })),
    (error: unknown) => error instanceof Error && error.message === ENCRYPTED_CONNECTION_REQUIRED,
  );
  // Untrusted peer sending x-forwarded-proto: https is refused.
  await assert.rejects(
    () => policy.check("org-1", req({ remoteAddress: "203.0.113.5", proto: "https" })),
    (error: unknown) => error instanceof Error && error.message === ENCRYPTED_CONNECTION_REQUIRED,
  );
  // Trusted proxy forwarding https passes.
  await policy.check("org-1", req({ remoteAddress: "10.0.0.1", proto: "https" }));
  // Direct TLS passes regardless of peer IP.
  await policy.check("org-1", req({ encrypted: true, remoteAddress: "203.0.113.5" }));
  // Another organization with the policy off still allows plain HTTP.
  await policy.check("org-2", req({ remoteAddress: "203.0.113.5" }));
});

test("transport policy fails closed when configuration cannot be read", async () => {
  const broken = {
    value: async () => { throw new Error("db down"); },
  } as unknown as Parameters<typeof createTransportPolicy>[0];
  const policy = createTransportPolicy(broken, []);
  await assert.rejects(
    () => policy.check("org-1", req({ encrypted: true, remoteAddress: "127.0.0.1" })),
    /could not be checked/,
  );
});
