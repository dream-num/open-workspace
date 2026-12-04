import assert from "node:assert/strict";
import { test } from "node:test";
import { trustedDomainSettingKeys } from "@open-workspace/core/trusted-domains";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets, sealer } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryOrganization } from "./memory.ts";
import { createTrustedDomains, trustedDomainSettings } from "./trusted-domains.ts";

test("trusted domains service allows all when off, and enforces allowlist + own verified domains when on", async () => {
  const repository = memoryOrganization([
    { id: "u-ada", name: "Ada", email: "ada@example.com" },
    { id: "u-partner", name: "Grace", email: "grace@partner.example" },
    { id: "u-other", name: "Mallory", email: "mallory@untrusted.example" },
    { id: "u-noemail", name: "Nameless" },
  ]);
  await repository.putMember("default", "u-ada", "owner", "active", "first", 1);
  await repository.putMember("default", "u-partner", "guest", "active", "invitation", 2);
  await repository.putMember("default", "u-other", "guest", "active", "invitation", 3);
  await repository.putMember("default", "u-noemail", "guest", "active", "invitation", 4);
  await repository.putDomain({ domain: "company.example", workspace: "default", verification: "v", verifiedAt: 5, addedAt: 5 });
  await repository.putTrustedDomain("default", { domain: "partner.example", addedBy: "u-ada", addedAt: 6 });

  const configRepo = memoryConfig();
  const configuration = createConfiguration({
    definitions: trustedDomainSettings,
    deployment: loadDeployment(trustedDomainSettings, {}),
    repository: configRepo,
    secrets: sealedSecrets(configRepo, sealer(() => Buffer.alloc(32, 1))),
  });
  const { port } = createTrustedDomains({
    repository, configuration,
    memberships: { membersByAddress: async () => new Map([["ada@example.com", "owner"]]) },
  });

  // Off by default: everything passes.
  await port.checkUser("default", "u-other", "share");
  await port.checkAddress("default", "stranger@untrusted.example", "invite");

  // Turn policy on.
  await configuration.change(trustedDomainSettingKeys.only, "organization", { organization: "default" }, { value: true, expectedVersion: 0, actor: "u-ada" });

  // Internal member, trusted guest, and verified org domain pass.
  await port.checkUser("default", "u-ada", "share");
  await port.checkUser("default", "u-partner", "share");
  await port.checkAddress("default", "bob@company.example", "invite");
  await port.checkAddress("default", "grace@partner.example", "invite");
  await port.checkAddresses("default", ["ada@example.com", "grace@partner.example"], "message");

  // Unlisted domain and guest without email are refused with clear reasons.
  await assert.rejects(() => port.checkUser("default", "u-other", "share"), /untrusted\.example is not on the trusted domains list/);
  await assert.rejects(() => port.checkUser("default", "u-noemail", "share"), /no verified domain/);
  await assert.rejects(() => port.checkAddress("default", "stranger@untrusted.example", "invite"), /guest invitations.*untrusted\.example/);
  await assert.rejects(() => port.checkAddresses("default", ["grace@partner.example", "stranger@untrusted.example"], "message"), /messaging outside.*untrusted\.example/);
});
