import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import fastify from "fastify";
import {
  accountCapabilities,
  accountEvents,
  accountProfileSettings,
  accountRoutes,
  AVATAR_MAX_BYTES,
  avatarUrl,
  PROFILE_BIO_MAX,
  type AvatarView,
  type ProfileView,
} from "@open-workspace/core/accounts";
import type { Principal } from "@open-workspace/core/api";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  personalOnboardingCapabilities,
  personalOnboardingChanged,
  type PersonalOnboardingView,
} from "@open-workspace/core/setup";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import {
  detectRasterAvatarType,
  effectiveProfilePolicy,
  PROFILE_ROUTE,
  profileAndOnboardingService,
  profileSettings,
} from "./profile-onboarding.ts";
import type {
  AccountsRepository,
  StoredPersonalOnboarding,
  StoredUserAvatar,
  StoredUserProfile,
} from "./repository.ts";
import type { StoredScimToken } from "./scim-repository.ts";
import type { StoredSsoProvider } from "./sso-repository.ts";

const NOW = 1_750_000_000_000;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);

interface PublishedEvent {
  workspace: string;
  type: string;
  data: Record<string, unknown>;
  subject?: string;
}

function makeHarness(options: {
  settings?: Record<string, Record<string, ConfigValue>>;
  sso?: Record<string, Partial<StoredSsoProvider>[]>;
  scim?: Record<string, Partial<StoredScimToken>[]>;
  memberships?: Record<string, { id: string; name: string; role: "owner" | "admin" | "member" | "guest" }[]>;
} = {}) {
  const profiles = new Map<string, StoredUserProfile>();
  const avatars = new Map<string, StoredUserAvatar>();
  const onboarding = new Map<string, StoredPersonalOnboarding>();
  const published: PublishedEvent[] = [];
  let clock = NOW;

  const repository = {
    atomically: <T,>(change: (store: AccountsRepository) => Promise<T>) => change(repository),
    async putUser(user: { id: string; name: string; email?: string; picture?: string }) {
      const existing = profiles.get(user.id);
      if (existing) {
        profiles.set(user.id, {
          id: user.id,
          name: existing.nameCustomized ? existing.name : user.name,
          email: user.email,
          picture: existing.avatarCustomized ? existing.picture : user.picture,
          ...(existing.bio ? { bio: existing.bio } : {}),
          nameCustomized: existing.nameCustomized,
          avatarCustomized: existing.avatarCustomized,
        });
      } else {
        profiles.set(user.id, {
          id: user.id,
          name: user.name,
          email: user.email,
          picture: user.picture,
          nameCustomized: false,
          avatarCustomized: false,
        });
      }
    },
    async userProfile(userId: string) {
      const found = profiles.get(userId);
      return found ? { ...found } : undefined;
    },
    async updateUserName(userId: string, name: string, customized = true) {
      const existing = profiles.get(userId);
      if (!existing) return false;
      profiles.set(userId, { ...existing, name, nameCustomized: customized });
      return true;
    },
    async updateUserProfile(userId: string, patch: { name?: string; nameCustomized?: boolean; bio?: string }) {
      const existing = profiles.get(userId);
      if (!existing) return false;
      const next: StoredUserProfile = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name, nameCustomized: patch.nameCustomized ?? true } : {}),
      };
      if (patch.bio !== undefined) {
        if (patch.bio) {
          next.bio = patch.bio;
        } else {
          delete next.bio;
        }
      }
      profiles.set(userId, next);
      return true;
    },
    async userAvatar(userId: string) {
      const found = avatars.get(userId);
      return found ? { ...found, data: new Uint8Array(found.data) } : undefined;
    },
    async putUserAvatar(avatar: StoredUserAvatar, pictureUrl: string) {
      const existing = profiles.get(avatar.userId);
      if (!existing) return false;
      avatars.set(avatar.userId, { ...avatar, data: new Uint8Array(avatar.data) });
      profiles.set(avatar.userId, { ...existing, picture: pictureUrl, avatarCustomized: true });
      return true;
    },
    async removeUserAvatar(userId: string, portraitUrl?: string) {
      const existing = profiles.get(userId);
      if (!existing) return false;
      avatars.delete(userId);
      profiles.set(userId, { ...existing, picture: portraitUrl, avatarCustomized: Boolean(portraitUrl) });
      return true;
    },
    async personalOnboarding(workspace: string, userId: string) {
      const found = onboarding.get(`${workspace}:${userId}`);
      return found ? { ...found, completedSteps: [...found.completedSteps] } : undefined;
    },
    async putPersonalOnboarding(entry: StoredPersonalOnboarding) {
      onboarding.set(`${entry.workspace}:${entry.userId}`, { ...entry, completedSteps: [...entry.completedSteps] });
    },
    sso: {
      list: async (workspace: string) => (options.sso?.[workspace] ?? []) as StoredSsoProvider[],
    },
    scim: {
      listTokens: async (workspace: string) => (options.scim?.[workspace] ?? []) as StoredScimToken[],
    },
  } as unknown as AccountsRepository;

  const memberships = {
    of: async (userId: string) => options.memberships?.[userId] ?? [],
  } as unknown as Memberships;

  const orgSettings = options.settings ?? {};
  const configuration = {
    resolve: async (key: string, at?: { organization?: string }) => {
      const orgValues = at?.organization ? orgSettings[at.organization] : undefined;
      if (orgValues && Object.hasOwn(orgValues, key)) {
        return { key, value: orgValues[key], source: "organization" as const };
      }
      const def = profileSettings.find((entry) => entry.key === key);
      return { key, value: def?.default, source: "default" as const };
    },
    value: async (key: string, at?: { organization?: string }) => {
      const orgValues = at?.organization ? orgSettings[at.organization] : undefined;
      if (orgValues && Object.hasOwn(orgValues, key)) return orgValues[key];
      return profileSettings.find((entry) => entry.key === key)?.default;
    },
  } as unknown as ConfigurationService;

  const events = {
    publish: async (context: ExecutionContext, type: string, data: Record<string, unknown>, meta?: { subject?: string }) => {
      published.push({ workspace: context.workspace, type, data, subject: meta?.subject });
    },
  } as unknown as Events;

  const service = profileAndOnboardingService({
    repository,
    memberships,
    configuration,
    events,
    now: () => clock,
  });

  const capMap = new Map<string, Capability>(service.capabilities.map((cap) => [cap.definition.id, cap]));
  const call = <T,>(id: string, input: Record<string, unknown>, context: ExecutionContext) =>
    capMap.get(id)!.run(input, context) as Promise<T>;

  return {
    repository,
    memberships,
    configuration,
    service,
    published,
    call,
    setNow: (value: number) => { clock = value; },
  };
}

const personContext = (workspace: string, id: string, name: string, more: Partial<ExecutionContext> = {}): ExecutionContext => ({
  workspace,
  role: "member",
  actor: { id, name, kind: "person" },
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-1",
  ...more,
});

test("profile self-edit policy defaults respect active SSO and SCIM directories unless explicitly overridden by admin", async () => {
  const { service, repository, configuration } = makeHarness({
    sso: {
      "org-sso": [{ id: "p1", workspace: "org-sso", enabled: true }],
      "org-sso-off": [{ id: "p2", workspace: "org-sso-off", enabled: false }],
      "org-sso-override": [{ id: "p3", workspace: "org-sso-override", enabled: true }],
    },
    scim: {
      "org-scim": [{ id: "t1", workspace: "org-scim", revokedAt: undefined, expiresAt: NOW + 60_000 }],
      "org-scim-revoked": [{ id: "t2", workspace: "org-scim-revoked", revokedAt: NOW - 1 }],
      "org-scim-expired": [{ id: "t3", workspace: "org-scim-expired", expiresAt: NOW - 1 }],
    },
    settings: {
      "org-sso-override": { [accountProfileSettings.memberCanEditName]: true },
      "org-locked": {
        [accountProfileSettings.memberCanEditName]: false,
        [accountProfileSettings.memberCanEditAvatar]: false,
      },
    },
  });

  assert.deepEqual(await service.effectivePolicy("org-plain"), { canEditName: true, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-sso"), { canEditName: false, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-sso-off"), { canEditName: true, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-scim"), { canEditName: false, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-scim-revoked"), { canEditName: true, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-scim-expired"), { canEditName: true, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-sso-override"), { canEditName: true, canEditAvatar: true });
  assert.deepEqual(await service.effectivePolicy("org-locked"), { canEditName: false, canEditAvatar: false });

  // Exported helper matches service behavior.
  assert.deepEqual(await effectiveProfilePolicy("org-sso", { repository, configuration, now: () => NOW }), {
    canEditName: false,
    canEditAvatar: true,
  });
});

test("updateProfile validates input, enforces policy & in-person actor, marks nameCustomized, and emits profileChanged", async () => {
  const { repository, call, published } = makeHarness({
    sso: { "org-sso": [{ id: "p1", workspace: "org-sso", enabled: true }] },
    settings: { "org-locked": { [accountProfileSettings.memberCanEditName]: false } },
  });
  await repository.putUser({ id: "u-ada", name: "Ada Initial", email: "ada@example.com" }, NOW, true);

  // Refused in org with explicit false or active SSO.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "Ada New" }, personContext("org-locked", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden" && /centrally/.test(error.message),
  );
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "Ada New" }, personContext("org-sso", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Refused for delegated apps and agents.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "Ada Bot" }, personContext("org-open", "u-ada", "Ada Initial", {
      delegation: { grant: "g1", client: "app1", name: "App 1" },
    })),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "Ada Agent" }, personContext("org-open", "u-ada", "Ada Initial", {
      actor: { id: "u-ada", name: "Ada", kind: "person", agent: { id: "agent-1", name: "Mochi" } },
    })),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Blank or overly long names refused.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "   " }, personContext("org-open", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "a".repeat(101) }, personContext("org-open", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );

  // Allowed update trims name, marks nameCustomized, survives IdP sync, and emits event.
  const updated = await call<ProfileView>(
    accountCapabilities.updateProfile.id,
    { name: "  Ada Lovelace  " },
    personContext("org-open", "u-ada", "Ada Initial"),
  );
  assert.deepEqual(updated, {
    id: "u-ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
    nameCustomized: true,
    avatarCustomized: false,
  });
  await repository.putUser({ id: "u-ada", name: "IdP Sync Overwrite", email: "ada@example.com" }, NOW + 1000, true);
  assert.equal((await repository.userProfile("u-ada"))?.name, "Ada Lovelace");
  assert.deepEqual(published, [{
    workspace: "org-open",
    type: accountEvents.profileChanged.type,
    data: { account: "u-ada", fields: ["name"] },
    subject: "u-ada",
  }]);
});

test("updateProfile supports self-service bio even when display name is locked, validates max length, and updates GET /workspace-api/identity/profile", async (t) => {
  const { repository, service, call, published } = makeHarness({
    sso: { "org-sso": [{ id: "p1", workspace: "org-sso", enabled: true }] },
    settings: { "org-locked": { [accountProfileSettings.memberCanEditName]: false } },
  });
  await repository.putUser({ id: "u-ada", name: "Ada Initial", email: "ada@example.com" }, NOW, true);

  // Empty update (neither name nor bio) is refused with invalid_input.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, {}, personContext("org-open", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );

  // Bio exceeding PROFILE_BIO_MAX (160 chars) is rejected with invalid_input.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { bio: "x".repeat(PROFILE_BIO_MAX + 1) }, personContext("org-locked", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );

  // Delegated apps and agents cannot update bio either.
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { bio: "Delegated bio" }, personContext("org-open", "u-ada", "Ada Initial", {
      delegation: { grant: "g1", client: "app1", name: "App 1" },
    })),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Updating bio alone succeeds even when identity.memberCanEditName is false (explicit lock and SSO org).
  const bioOnly = await call<ProfileView>(
    accountCapabilities.updateProfile.id,
    { bio: "  Building deterministic engines  " },
    personContext("org-locked", "u-ada", "Ada Initial"),
  );
  assert.deepEqual(bioOnly, {
    id: "u-ada",
    name: "Ada Initial",
    email: "ada@example.com",
    bio: "Building deterministic engines",
    nameCustomized: false,
    avatarCustomized: false,
  });
  assert.deepEqual(published.at(-1), {
    workspace: "org-locked",
    type: accountEvents.profileChanged.type,
    data: { account: "u-ada", fields: ["bio"] },
    subject: "u-ada",
  });

  // Exactly PROFILE_BIO_MAX characters is accepted in an SSO-managed org too.
  const exactMax = "b".repeat(PROFILE_BIO_MAX);
  const maxResult = await call<ProfileView>(
    accountCapabilities.updateProfile.id,
    { bio: exactMax },
    personContext("org-sso", "u-ada", "Ada Initial"),
  );
  assert.equal(maxResult.bio, exactMax);

  // Updating both name and bio is refused when identity.memberCanEditName is false (leaves profile unchanged).
  await assert.rejects(
    () => call(accountCapabilities.updateProfile.id, { name: "Ada Blocked", bio: "Should not save" }, personContext("org-locked", "u-ada", "Ada Initial")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden" && /centrally/.test(error.message),
  );
  const unchanged = await repository.userProfile("u-ada");
  assert.equal(unchanged?.name, "Ada Initial");
  assert.equal(unchanged?.bio, exactMax);

  // Updating both name and bio succeeds when allowed and emits fields: ["name", "bio"].
  const both = await call<ProfileView>(
    accountCapabilities.updateProfile.id,
    { name: "  Ada Lovelace  ", bio: "  First programmer  " },
    personContext("org-open", "u-ada", "Ada Initial"),
  );
  assert.deepEqual(both, {
    id: "u-ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
    bio: "First programmer",
    nameCustomized: true,
    avatarCustomized: false,
  });
  assert.deepEqual(published.at(-1), {
    workspace: "org-open",
    type: accountEvents.profileChanged.type,
    data: { account: "u-ada", fields: ["name", "bio"] },
    subject: "u-ada",
  });

  // GET /workspace-api/identity/profile returns the updated bio alongside policy flags.
  const app = fastify();
  t.after(() => app.close());
  app.decorateRequest("principal", null);
  service.serve({
    app,
    allow: () => async (request: { principal: Principal | null }) => {
      request.principal = {
        user: { id: "u-ada", name: "Ada Initial", email: "ada@example.com" },
        kind: "person",
        scopes: ["read", "write"],
        workspace: { id: "org-locked", name: "Locked Org", role: "member" },
      };
    },
  } as unknown as ServerContext);

  const beforeClear = await app.inject({ method: "GET", url: PROFILE_ROUTE });
  assert.equal(beforeClear.statusCode, 200);
  assert.deepEqual(beforeClear.json(), {
    id: "u-ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
    bio: "First programmer",
    nameCustomized: true,
    avatarCustomized: false,
    canEditName: false,
    canEditAvatar: true,
  });

  // Empty string clears bio and omits it from ProfileView and GET /workspace-api/identity/profile.
  const cleared = await call<ProfileView>(
    accountCapabilities.updateProfile.id,
    { bio: "   " },
    personContext("org-locked", "u-ada", "Ada Lovelace"),
  );
  assert.equal(cleared.bio, undefined);
  assert.deepEqual(published.at(-1), {
    workspace: "org-locked",
    type: accountEvents.profileChanged.type,
    data: { account: "u-ada", fields: ["bio"] },
    subject: "u-ada",
  });

  const afterClear = await app.inject({ method: "GET", url: PROFILE_ROUTE });
  assert.equal(afterClear.statusCode, 200);
  assert.equal(afterClear.json().bio, undefined);
});

test("setAvatar & removeAvatar verify magic bytes, reject SVG/HTML/oversize payloads, and enforce avatar policy", async () => {
  assert.equal(detectRasterAvatarType(PNG_BYTES), "image/png");
  assert.equal(detectRasterAvatarType(JPEG_BYTES), "image/jpeg");
  assert.equal(detectRasterAvatarType(GIF_BYTES), "image/gif");
  assert.equal(detectRasterAvatarType(WEBP_BYTES), "image/webp");
  assert.equal(detectRasterAvatarType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")), undefined);
  assert.equal(detectRasterAvatarType(Buffer.from("<?xml version='1.0'?><svg/>")), undefined);
  assert.equal(detectRasterAvatarType(Buffer.from("<!DOCTYPE html><html></html>")), undefined);

  const { repository, call, published } = makeHarness({
    settings: { "org-badge": { [accountProfileSettings.memberCanEditAvatar]: false } },
  });
  await repository.putUser({ id: "u-ada", name: "Ada", email: "ada@example.com" }, NOW, true);
  const ctx = personContext("org-open", "u-ada", "Ada");

  // Rejects SVG even when spoofed as image/png.
  const svgB64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>").toString("base64");
  await assert.rejects(
    () => call(accountCapabilities.setAvatar.id, { mediaType: "image/png", dataBase64: svgB64 }, ctx),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input" && /SVG/i.test(error.message),
  );

  // Rejects declared mediaType mismatch (PNG bytes claimed as image/jpeg).
  await assert.rejects(
    () => call(accountCapabilities.setAvatar.id, { mediaType: "image/jpeg", dataBase64: Buffer.from(PNG_BYTES).toString("base64") }, ctx),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );

  // Rejects payloads larger than AVATAR_MAX_BYTES (2 MiB).
  const huge = Buffer.alloc(AVATAR_MAX_BYTES + 16);
  huge.set(PNG_BYTES, 0);
  await assert.rejects(
    () => call(accountCapabilities.setAvatar.id, { mediaType: "image/png", dataBase64: huge.toString("base64") }, ctx),
    (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input",
  );

  // Refused when org disables memberCanEditAvatar.
  await assert.rejects(
    () => call(accountCapabilities.setAvatar.id, { mediaType: "image/png", dataBase64: Buffer.from(PNG_BYTES).toString("base64") }, personContext("org-badge", "u-ada", "Ada")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Valid WebP upload persists bytes, computes SHA-256, sets picture URL, and emits profileChanged.
  const expectedSha = createHash("sha256").update(WEBP_BYTES).digest("hex");
  const setResult = await call<AvatarView>(accountCapabilities.setAvatar.id, {
    mediaType: "image/webp",
    dataBase64: Buffer.from(WEBP_BYTES).toString("base64"),
  }, ctx);
  assert.deepEqual(setResult, {
    userId: "u-ada",
    picture: avatarUrl("u-ada", expectedSha.slice(0, 12)),
    mediaType: "image/webp",
    sha256: expectedSha,
    updatedAt: NOW,
    avatarCustomized: true,
  });

  // Remove clears stored avatar & custom flag.
  const removeResult = await call<AvatarView>(accountCapabilities.removeAvatar.id, {}, ctx);
  assert.deepEqual(removeResult, { userId: "u-ada", avatarCustomized: false });
  assert.equal(await repository.userAvatar("u-ada"), undefined);
  assert.equal((await repository.userProfile("u-ada"))?.picture, undefined);
  assert.equal(published.length, 2);
});

test("GET /workspace-api/identity/avatar/:userId enforces authentication, caching headers, and strict cross-org isolation", async (t) => {
  const { repository, service } = makeHarness({
    sso: { "org-a": [{ id: "p1", workspace: "org-a", enabled: true }] },
    memberships: {
      "u-ada": [{ id: "org-a", name: "Org A", role: "member" }],
      "u-bob": [{ id: "org-a", name: "Org A", role: "member" }],
      "u-eve": [{ id: "org-b", name: "Org B", role: "member" }],
    },
  });
  await repository.putUser({ id: "u-ada", name: "Ada", email: "ada@a.example" }, NOW, true);
  await repository.putUser({ id: "u-eve", name: "Eve", email: "eve@b.example" }, NOW, true);
  const sha = createHash("sha256").update(PNG_BYTES).digest("hex");
  await repository.putUserAvatar({ userId: "u-ada", mediaType: "image/png", data: PNG_BYTES, sha256: sha, updatedAt: NOW }, avatarUrl("u-ada", sha.slice(0, 12)));

  const app = fastify();
  t.after(() => app.close());
  const principals = new Map<string, Principal>([
    ["ada", { user: { id: "u-ada", name: "Ada", email: "ada@a.example" }, kind: "person", scopes: ["read", "write"], workspace: { id: "org-a", name: "Org A", role: "member" } }],
    ["bob", { user: { id: "u-bob", name: "Bob", email: "bob@a.example" }, kind: "person", scopes: ["read", "write"], workspace: { id: "org-a", name: "Org A", role: "member" } }],
    ["eve", { user: { id: "u-eve", name: "Eve", email: "eve@b.example" }, kind: "person", scopes: ["read", "write"], workspace: { id: "org-b", name: "Org B", role: "member" } }],
  ]);
  const serverContext = {
    app,
    allow: () => async (request: { headers: Record<string, string | string[] | undefined>; principal: Principal | null }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
      const who = typeof request.headers["x-test-user"] === "string" ? principals.get(request.headers["x-test-user"]) : undefined;
      if (!who) return reply.code(401).send({ message: "Sign in." });
      request.principal = who;
    },
  } as unknown as ServerContext;
  app.decorateRequest("principal", null);
  service.serve(serverContext);

  // Unauthenticated rejected.
  assert.equal((await app.inject({ method: "GET", url: `${accountRoutes.avatar}/u-ada` })).statusCode, 401);

  // Self read returns binary with security & cache headers.
  const selfRes = await app.inject({ method: "GET", url: `${accountRoutes.avatar}/u-ada`, headers: { "x-test-user": "ada" } });
  assert.equal(selfRes.statusCode, 200);
  assert.equal(selfRes.headers["content-type"], "image/png");
  assert.equal(selfRes.headers["x-content-type-options"], "nosniff");
  assert.equal(selfRes.headers["cache-control"], "private, max-age=86400");
  assert.equal(selfRes.headers.etag, `"${sha}"`);
  assert.deepEqual([...selfRes.rawPayload], [...PNG_BYTES]);

  // Conditional ETag returns 304.
  const notModified = await app.inject({
    method: "GET",
    url: `${accountRoutes.avatar}/u-ada`,
    headers: { "x-test-user": "ada", "if-none-match": `"${sha}"` },
  });
  assert.equal(notModified.statusCode, 304);

  // Colleague in same active org can read avatar.
  const sameOrg = await app.inject({ method: "GET", url: `${accountRoutes.avatar}/u-ada`, headers: { "x-test-user": "bob" } });
  assert.equal(sameOrg.statusCode, 200);

  // User in a different organization receives 404 (zero cross-org leakage).
  const crossOrg = await app.inject({ method: "GET", url: `${accountRoutes.avatar}/u-ada`, headers: { "x-test-user": "eve" } });
  assert.equal(crossOrg.statusCode, 404);
  assert.equal(crossOrg.headers["cache-control"], "no-store");

  // Profile read helper exposes effective policy booleans (org-a has SSO -> canEditName=false, canEditAvatar=true).
  const profileRes = await app.inject({ method: "GET", url: PROFILE_ROUTE, headers: { "x-test-user": "ada" } });
  assert.equal(profileRes.statusCode, 200);
  assert.deepEqual(profileRes.json(), {
    id: "u-ada",
    name: "Ada",
    email: "ada@a.example",
    picture: avatarUrl("u-ada", sha.slice(0, 12)),
    nameCustomized: false,
    avatarCustomized: true,
    canEditName: false,
    canEditAvatar: true,
  });
});

test("personal onboarding capabilities track per-org state transitions and emit personalOnboardingChanged", async () => {
  const { call, published, setNow } = makeHarness();
  const orgA = personContext("org-a", "u-grace", "Grace");
  const orgB = personContext("org-b", "u-grace", "Grace");

  // Initial pending state.
  assert.deepEqual(await call<PersonalOnboardingView>(personalOnboardingCapabilities.get.id, {}, orgA), {
    workspace: "org-a",
    userId: "u-grace",
    state: "pending",
    completedSteps: [],
    remainingSteps: ["profile", "agent", "skills"],
  });

  // Completing first step transitions to in_progress.
  setNow(NOW + 100);
  const step1 = await call<PersonalOnboardingView>(personalOnboardingCapabilities.completeStep.id, { step: "profile" }, orgA);
  assert.deepEqual(step1, {
    workspace: "org-a",
    userId: "u-grace",
    state: "in_progress",
    completedSteps: ["profile"],
    remainingSteps: ["agent", "skills"],
    updatedAt: NOW + 100,
  });

  // Deferring keeps already-completed steps intact.
  setNow(NOW + 200);
  const deferred = await call<PersonalOnboardingView>(personalOnboardingCapabilities.defer.id, {}, orgA);
  assert.deepEqual(deferred, {
    workspace: "org-a",
    userId: "u-grace",
    state: "deferred",
    completedSteps: ["profile"],
    remainingSteps: ["agent", "skills"],
    updatedAt: NOW + 200,
  });

  // Completing remaining steps transitions to completed.
  setNow(NOW + 300);
  const step2 = await call<PersonalOnboardingView>(personalOnboardingCapabilities.completeStep.id, { step: "skills" }, orgA);
  assert.equal(step2.state, "in_progress");
  assert.deepEqual(step2.completedSteps, ["profile", "skills"]);
  assert.deepEqual(step2.remainingSteps, ["agent"]);

  setNow(NOW + 400);
  const step3 = await call<PersonalOnboardingView>(personalOnboardingCapabilities.completeStep.id, { step: "agent" }, orgA);
  assert.equal(step3.state, "completed");
  assert.deepEqual(step3.completedSteps, ["profile", "agent", "skills"]);
  assert.deepEqual(step3.remainingSteps, []);

  // Other org stays completely isolated (still pending), and finish completes it even with skipped steps.
  assert.equal((await call<PersonalOnboardingView>(personalOnboardingCapabilities.get.id, {}, orgB)).state, "pending");
  setNow(NOW + 500);
  const finishedB = await call<PersonalOnboardingView>(personalOnboardingCapabilities.finish.id, {}, orgB);
  assert.deepEqual(finishedB, {
    workspace: "org-b",
    userId: "u-grace",
    state: "completed",
    completedSteps: [],
    remainingSteps: ["profile", "agent", "skills"],
    updatedAt: NOW + 500,
  });

  assert.equal(published.length, 5);
  assert.ok(published.every((event) => event.type === personalOnboardingChanged.type));
  assert.equal(published[0].data.step, "profile");
  assert.equal(published[4].data.state, "completed");
});
