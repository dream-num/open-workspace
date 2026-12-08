import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { AccountsRepository } from "@open-workspace/identity-server/repository";
import type { ModelsRepository } from "@open-workspace/models-server/repository";
import type { OrganizationRepository } from "@open-workspace/organization-server/repository";

export function onboardingRepositoryTests(
  label: string,
  make: () => Promise<{
    accounts: AccountsRepository;
    organization: OrganizationRepository;
    models: ModelsRepository;
  }> | {
    accounts: AccountsRepository;
    organization: OrganizationRepository;
    models: ModelsRepository;
  },
) {
  test(`${label}: migration 695 persists profile customization flags and binary avatars while protecting IdP syncs`, async () => {
    const { accounts } = await make();
    await accounts.putUser({ id: "u-1", name: "Ada Initial", email: "ada@example.com", picture: "https://idp.example/ada.png" }, 100, true);

    const before = await accounts.userProfile("u-1");
    assert.deepEqual(before, {
      id: "u-1",
      name: "Ada Initial",
      email: "ada@example.com",
      picture: "https://idp.example/ada.png",
      nameCustomized: false,
      avatarCustomized: false,
    });

    // Self-service name edit marks nameCustomized=true.
    assert.equal(await accounts.updateUserName("u-1", "Ada Lovelace"), true);
    assert.equal(await accounts.updateUserName("u-missing", "Nobody"), false);

    // Self-service avatar upload stores binary bytes and sets avatarCustomized=true.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const sha256 = createHash("sha256").update(pngBytes).digest("hex");
    assert.equal(
      await accounts.putUserAvatar({ userId: "u-1", mediaType: "image/png", data: pngBytes, sha256, updatedAt: 200 }, "/workspace-api/identity/avatar/u-1?v=1"),
      true,
    );
    assert.equal(
      await accounts.putUserAvatar({ userId: "u-missing", mediaType: "image/png", data: pngBytes, sha256, updatedAt: 200 }, "/workspace-api/identity/avatar/u-missing"),
      false,
    );

    const avatar = await accounts.userAvatar("u-1");
    assert.ok(avatar);
    assert.equal(avatar.mediaType, "image/png");
    assert.equal(avatar.sha256, sha256);
    assert.equal(avatar.updatedAt, 200);
    assert.deepEqual([...avatar.data], [...pngBytes]);

    // Subsequent IdP putUser preserves customized name & avatar while updating email.
    await accounts.putUser({ id: "u-1", name: "IdP Overwrite", email: "ada.new@example.com", picture: "https://idp.example/new.png" }, 300, true);
    const preserved = await accounts.userProfile("u-1");
    assert.deepEqual(preserved, {
      id: "u-1",
      name: "Ada Lovelace",
      email: "ada.new@example.com",
      picture: "/workspace-api/identity/avatar/u-1?v=1",
      nameCustomized: true,
      avatarCustomized: true,
    });

    // Removing avatar clears binary row, picture, and avatarCustomized flag.
    assert.equal(await accounts.removeUserAvatar("u-1"), true);
    assert.equal(await accounts.userAvatar("u-1"), undefined);
    const afterRemove = await accounts.userProfile("u-1");
    assert.equal(afterRemove?.avatarCustomized, false);
    assert.equal(afterRemove?.picture, undefined);
  });

  test(`${label}: migration 696 stores per-organization personal onboarding state`, async () => {
    const { accounts } = await make();
    await accounts.putUser({ id: "u-onb", name: "Grace", email: "grace@example.com" }, 100, true);
    assert.equal(await accounts.personalOnboarding("default", "u-onb"), undefined);

    await accounts.putPersonalOnboarding({
      workspace: "default",
      userId: "u-onb",
      state: "in_progress",
      completedSteps: ["profile"],
      updatedAt: 1000,
    });
    assert.deepEqual(await accounts.personalOnboarding("default", "u-onb"), {
      workspace: "default",
      userId: "u-onb",
      state: "in_progress",
      completedSteps: ["profile"],
      updatedAt: 1000,
    });

    await accounts.putPersonalOnboarding({
      workspace: "default",
      userId: "u-onb",
      state: "completed",
      completedSteps: ["profile", "agent", "skills"],
      updatedAt: 2000,
    });
    assert.deepEqual(await accounts.personalOnboarding("default", "u-onb"), {
      workspace: "default",
      userId: "u-onb",
      state: "completed",
      completedSteps: ["profile", "agent", "skills"],
      updatedAt: 2000,
    });
  });

  test(`${label}: migration 697 manages one-time activation codes with atomic claim and revocation`, async () => {
    const { accounts } = await make();
    await accounts.putUser({ id: "u-act-1", name: "Lin", email: "lin@example.com" }, 100, false);
    await accounts.putUser({ id: "u-act-2", name: "Bo", email: "bo@example.com" }, 100, false);

    await accounts.putActivationCode({
      id: "act-1",
      workspace: "default",
      userId: "u-act-1",
      email: "Lin@Example.com",
      codeHash: "code-hash-1",
      linkHash: "link-hash-1",
      requireEmployeeId: true,
      issuedBy: "u-admin",
      createdAt: 1000,
      expiresAt: 5000,
    });
    await accounts.putActivationCode({
      id: "act-2",
      workspace: "default",
      userId: "u-act-2",
      email: "bo@example.com",
      codeHash: "code-hash-2",
      linkHash: "link-hash-2",
      requireEmployeeId: false,
      issuedBy: "u-admin",
      createdAt: 2000,
      expiresAt: 5000,
    });

    const byCode = await accounts.activationCodeByCodeHash("code-hash-1");
    assert.equal(byCode?.id, "act-1");
    assert.equal(byCode?.email, "lin@example.com");
    assert.equal(byCode?.requireEmployeeId, true);

    const byLink = await accounts.activationCodeByLinkHash("link-hash-2");
    assert.equal(byLink?.id, "act-2");
    assert.equal(byLink?.requireEmployeeId, false);

    assert.deepEqual((await accounts.activationCodes("default")).map((c) => c.id), ["act-2", "act-1"]);
    assert.deepEqual((await accounts.activationCodes("default", "u-act-1")).map((c) => c.id), ["act-1"]);

    // Atomic single-use claim under concurrency.
    const [first, second] = await Promise.all([
      accounts.claimActivationCode("act-1", 3000),
      accounts.claimActivationCode("act-1", 3000),
    ]);
    const winners = [first, second].filter(Boolean);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.usedAt, 3000);

    // Already-claimed code cannot be revoked.
    assert.equal(await accounts.revokeActivationCode("default", "act-1", 3500), false);

    // Pending code can be revoked once and then cannot be claimed.
    assert.equal(await accounts.revokeActivationCode("default", "act-2", 3500), true);
    assert.equal(await accounts.revokeActivationCode("default", "act-2", 3600), false);
    assert.equal(await accounts.claimActivationCode("act-2", 3700), undefined);
    assert.equal((await accounts.activationCodeById("default", "act-2"))?.revokedAt, 3500);
  });

  test(`${label}: migration 698 stores organization starter pack application and removal records`, async () => {
    const { organization } = await make();
    assert.deepEqual(await organization.starterPacks("default"), []);
    assert.equal(await organization.starterPack("default", "finance"), undefined);

    await organization.putStarterPack({
      workspace: "default",
      packId: "finance",
      status: "applied",
      components: ["departments", "policiesDrive", "skills"],
      resources: {
        departmentIds: ["d-fin", "d-fpa"],
        orgRoleIds: ["r-ctrl"],
        policiesDriveId: "td-policies",
        policyFileIds: ["f-te", "f-doa"],
        skillIds: ["s-exp"],
        approvalTemplateIds: [],
        sampleFileIds: [],
      },
      appliedBy: "u-admin",
      appliedAt: 1000,
    });

    const loaded = await organization.starterPack("default", "finance");
    assert.equal(loaded?.status, "applied");
    assert.equal(loaded?.resources.policiesDriveId, "td-policies");
    assert.deepEqual(loaded?.resources.departmentIds, ["d-fin", "d-fpa"]);

    await organization.putStarterPack({
      ...loaded!,
      status: "removed",
      removedAt: 2000,
    });
    const removed = await organization.starterPack("default", "finance");
    assert.equal(removed?.status, "removed");
    assert.equal(removed?.removedAt, 2000);
    assert.equal((await organization.starterPacks("default")).length, 1);
  });

  test(`${label}: migration 699 persists reasoningEffort on model role bindings and uses`, async () => {
    const { models } = await make();
    await models.putRole({
      workspace: "default",
      role: "chat",
      model: { connection: "c1", model: "gpt-5" },
      reasoningEffort: "high",
      version: 1,
      updatedBy: "u-admin",
      updatedAt: 1000,
    });
    const role = await models.role("default", "chat");
    assert.equal(role?.reasoningEffort, "high");

    await models.putUse({
      workspace: "default",
      use: "copilot.chat",
      enabled: true,
      followsRole: true,
      fallbacks: [],
      reasoningEffort: "low",
      version: 1,
      changedAt: 1000,
      changedBy: "u-admin",
    });
    const use = await models.use("default", "copilot.chat");
    assert.equal(use?.reasoningEffort, "low");
  });

  test(`${label}: migration 702 persists personal bio independently of display name, preserves it across putUser, and exposes it on Member`, async () => {
    const { accounts, organization } = await make();
    await accounts.putUser({ id: "u-bio", name: "Lin", email: "lin@example.com" }, 100, true);
    await organization.putMember("default", "u-bio", "member", "active", "invitation", 100);

    // Updating bio alone leaves nameCustomized=false and persists bio.
    assert.equal(await accounts.updateUserProfile("u-bio", { bio: "Staff Systems Engineer" }), true);
    assert.equal(await accounts.updateUserProfile("u-missing", { bio: "Nope" }), false);
    const afterBio = await accounts.userProfile("u-bio");
    assert.equal(afterBio?.bio, "Staff Systems Engineer");
    assert.equal(afterBio?.name, "Lin");
    assert.equal(afterBio?.nameCustomized, false);

    // Organization member read exposes bio from users.
    const member = await organization.member("default", "u-bio");
    assert.equal(member?.bio, "Staff Systems Engineer");

    // Subsequent IdP putUser updates uncustomized name while preserving bio.
    await accounts.putUser({ id: "u-bio", name: "Lin Chen", email: "lin@example.com" }, 200, true);
    const afterSync = await accounts.userProfile("u-bio");
    assert.equal(afterSync?.name, "Lin Chen");
    assert.equal(afterSync?.bio, "Staff Systems Engineer");

    // Updating both name and bio updates both and sets nameCustomized=true; clearing bio to "" omits it.
    assert.equal(await accounts.updateUserProfile("u-bio", { name: "Lin C.", bio: "" }), true);
    const cleared = await accounts.userProfile("u-bio");
    assert.equal(cleared?.name, "Lin C.");
    assert.equal(cleared?.nameCustomized, true);
    assert.equal(cleared?.bio, undefined);
  });
}
