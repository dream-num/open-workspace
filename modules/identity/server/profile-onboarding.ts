import { createHash } from "node:crypto";
import {
  accountCapabilities,
  accountEvents,
  accountProfileSettings,
  accountRoutes,
  avatarStyles,
  AVATAR_MAX_BASE64_LENGTH,
  AVATAR_MAX_BYTES,
  avatarUrl,
  isAllowedAvatarMediaType,
  PROFILE_BIO_MAX,
  type AvatarMediaType,
  type AvatarView,
  type ProfileView,
  type SetAvatarInput,
  type UpdateProfileInput,
} from "@open-workspace/core/accounts";
import { memberPortraitIds, memberPortraitUrl } from "@open-workspace/core/member-portraits";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  personalOnboardingCapabilities,
  personalOnboardingChanged,
  personalOnboardingSteps,
  type PersonalOnboardingStep,
  type PersonalOnboardingView,
} from "@open-workspace/core/setup";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { AccountsRepository, StoredPersonalOnboarding } from "./repository.ts";

/*
 * Self-service member profile editing (display name, personal bio/signature & raster avatar), organization
 * profile-edit policies, authenticated avatar delivery with cross-organization isolation, and per-organization
 * personal onboarding progress.
 */

export const PROFILE_ROUTE = "/workspace-api/identity/profile";

/** Organization-scoped live settings controlling whether members may edit their own name and avatar. */
export const profileSettings: ConfigDefinition[] = [
  {
    key: accountProfileSettings.defaultAvatarStyle,
    version: 1,
    type: "enum",
    options: [...avatarStyles],
    optionLabels: { portraits: "3D portraits", initials: "Name initials" },
    label: "Default member avatar",
    description: "Choose how members appear when they have no profile picture.",
    default: "portraits",
    scopes: ["organization"],
    effect: "live",
  },
  {
    key: accountProfileSettings.memberCanEditName,
    version: 1,
    type: "boolean",
    label: "Members may edit their own display name",
    description: "Whether members can update their own display name in their profile. When unset and the organization has active SSO or SCIM provisioning, display names remain centrally managed unless an administrator enables this.",
    default: true,
    scopes: ["organization"],
    effect: "live",
  },
  {
    key: accountProfileSettings.memberCanEditAvatar,
    version: 1,
    type: "boolean",
    label: "Members may change their own profile photo",
    description: "Allow members to choose a built-in portrait, upload a photo (PNG, JPEG, GIF, or WebP), or restore the organization default.",
    default: true,
    scopes: ["organization"],
    effect: "live",
  },
];

export interface EffectiveProfilePolicy {
  canEditName: boolean;
  canEditAvatar: boolean;
}

/**
 * Inspects raster image magic bytes to identify PNG, JPEG, GIF (87a/89a), or WebP.
 * Strictly rejects SVG, XML, HTML, and any unknown binary payload.
 */
export function detectRasterAvatarType(bytes: Uint8Array): AvatarMediaType | undefined {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes.length >= 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

/** Strictly decodes a base64 image string and enforces AVATAR_MAX_BYTES without accepting malformed characters. */
export function decodeAvatarBase64(raw: unknown): Uint8Array {
  if (typeof raw !== "string") {
    throw new WorkspaceError("invalid_input", "Avatar image data must be a base64-encoded string.");
  }
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length > AVATAR_MAX_BASE64_LENGTH) {
    throw new WorkspaceError("invalid_input", "Avatar image exceeds the 2 MiB size limit or is empty.");
  }
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new WorkspaceError("invalid_input", "Avatar image data is not valid base64.");
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) {
    throw new WorkspaceError("invalid_input", "Avatar image must be between 1 byte and 2 MiB.");
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Whether the organization currently has an enabled SSO provider or an active SCIM 2.0 provisioning token. */
export async function hasManagedDirectory(
  repository: Pick<AccountsRepository, "sso" | "scim">,
  workspace: string,
  now: number,
): Promise<boolean> {
  const ssoList = await repository.sso?.list(workspace).catch(() => []) ?? [];
  if (ssoList.some((entry) => entry.enabled)) return true;
  const scimList = await repository.scim?.listTokens(workspace).catch(() => []) ?? [];
  return scimList.some((entry) => entry.revokedAt === undefined && (entry.expiresAt === undefined || entry.expiresAt > now));
}

/**
 * Resolves the effective name & avatar self-edit policy for `workspace`:
 * - If an administrator explicitly configured `identity.memberCanEditName`, that setting governs.
 * - Otherwise, organizations with active OIDC/SAML SSO or SCIM provisioning default to read-only names (`false`)
 *   so corporate real-name directories stay authoritative; other organizations default to `true`.
 * - `identity.memberCanEditAvatar` defaults to `true` unless explicitly disabled by an administrator.
 */
export async function effectiveProfilePolicy(
  workspace: string,
  deps: {
    repository: Pick<AccountsRepository, "sso" | "scim">;
    configuration?: ConfigurationService;
    now?: () => number;
  },
): Promise<EffectiveProfilePolicy> {
  const now = deps.now?.() ?? Date.now();
  const at = { organization: workspace };

  let canEditName: boolean;
  if (deps.configuration && typeof deps.configuration.resolve === "function") {
    const resolved = await deps.configuration.resolve(accountProfileSettings.memberCanEditName, at).catch(() => undefined);
    if (resolved && resolved.source !== "default" && typeof resolved.value === "boolean") {
      canEditName = resolved.value;
    } else {
      canEditName = !(await hasManagedDirectory(deps.repository, workspace, now));
    }
  } else {
    const explicit = await deps.configuration?.value<boolean>(accountProfileSettings.memberCanEditName, at).catch(() => undefined);
    canEditName = typeof explicit === "boolean" ? explicit : !(await hasManagedDirectory(deps.repository, workspace, now));
  }

  let canEditAvatar = true;
  if (deps.configuration && typeof deps.configuration.resolve === "function") {
    const resolved = await deps.configuration.resolve(accountProfileSettings.memberCanEditAvatar, at).catch(() => undefined);
    if (resolved && typeof resolved.value === "boolean") canEditAvatar = resolved.value;
  } else {
    const explicit = await deps.configuration?.value<boolean>(accountProfileSettings.memberCanEditAvatar, at).catch(() => undefined);
    if (typeof explicit === "boolean") canEditAvatar = explicit;
  }

  return { canEditName, canEditAvatar };
}

function buildOnboardingView(
  workspace: string,
  userId: string,
  stored?: StoredPersonalOnboarding,
): PersonalOnboardingView {
  const done = new Set<PersonalOnboardingStep>(stored?.completedSteps ?? []);
  const completedSteps = personalOnboardingSteps.filter((step) => done.has(step));
  const remainingSteps = personalOnboardingSteps.filter((step) => !done.has(step));
  return {
    workspace,
    userId,
    state: stored?.state ?? "pending",
    completedSteps,
    remainingSteps,
    ...(stored?.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
  };
}

export interface ProfileOnboardingOptions {
  repository: AccountsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  events?: Events;
  now?: () => number;
}

export function profileAndOnboardingService(options: ProfileOnboardingOptions) {
  const { repository, memberships, configuration, events } = options;
  const clock = options.now ?? (() => Date.now());
  const policyOf = (workspace: string) => effectiveProfilePolicy(workspace, { repository, configuration, now: clock });

  const capability = <Input,>(
    definition: Capability["definition"],
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({ definition, run: run as Capability["run"] });

  /** Self-service profile changes require the signed-in person acting directly in person. */
  const requireInPerson = (context: ExecutionContext, action: string): string => {
    if (context.delegation || context.actor.kind !== "person" || context.actor.agent) {
      throw new WorkspaceError("forbidden", `Only you, acting in person, may ${action}.`);
    }
    return context.actor.id;
  };

  const requirePerson = (context: ExecutionContext): string => {
    if (context.actor.kind !== "person") {
      throw new WorkspaceError("forbidden", "Personal onboarding applies to signed-in people only.");
    }
    return context.actor.id;
  };

  async function saveAvatar(userId: string, input: SetAvatarInput): Promise<AvatarView> {
    if ("portraitId" in input) {
      if (!memberPortraitIds.includes(input.portraitId)) throw new WorkspaceError("invalid_input", "Unknown member portrait.");
      const picture = memberPortraitUrl(input.portraitId);
      const saved = await repository.atomically(store => store.removeUserAvatar(userId, picture));
      if (!saved) throw new WorkspaceError("not_found", "Account profile was not found.");
      return { userId, picture, avatarCustomized: true };
    }
    if (!isAllowedAvatarMediaType(input.mediaType)) {
      throw new WorkspaceError("invalid_input", "Unsupported avatar media type. Upload a PNG, JPEG, GIF, or WebP image (SVG is not allowed).");
    }
    const bytes = decodeAvatarBase64(input.dataBase64);
    const detected = detectRasterAvatarType(bytes);
    if (!detected) {
      throw new WorkspaceError("invalid_input", "Unsupported avatar image format. Upload a PNG, JPEG, GIF, or WebP image (SVG is not allowed).");
    }
    if (detected !== input.mediaType) {
      throw new WorkspaceError("invalid_input", `Avatar image bytes (${detected}) do not match declared media type (${input.mediaType}).`);
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const picture = avatarUrl(userId, digest.slice(0, 12));
    const updatedAt = clock();
    const saved = await repository.atomically(store => store.putUserAvatar(
      { userId, mediaType: detected, data: bytes, sha256: digest, updatedAt },
      picture,
    ));
    if (!saved) throw new WorkspaceError("not_found", "Account profile was not found.");
    return { userId, picture, mediaType: detected, sha256: digest, updatedAt, avatarCustomized: true };
  }

  const capabilities: Capability[] = [
    capability<UpdateProfileInput>(accountCapabilities.updateProfile, async (input, context) => {
      const userId = requireInPerson(context, "update your profile");
      const hasName = input.name !== undefined;
      const hasBio = input.bio !== undefined;
      if (!hasName && !hasBio) {
        throw new WorkspaceError("invalid_input", "Provide a display name or personal bio to update.");
      }

      let trimmedName: string | undefined;
      if (hasName) {
        const policy = await policyOf(context.workspace);
        if (!policy.canEditName) {
          throw new WorkspaceError("forbidden", "Your organization manages display names centrally.");
        }
        trimmedName = typeof input.name === "string" ? input.name.trim() : "";
        if (!trimmedName || trimmedName.length > 100) {
          throw new WorkspaceError("invalid_input", "Enter a display name between 1 and 100 characters.");
        }
      }

      let trimmedBio: string | undefined;
      if (hasBio) {
        if (typeof input.bio !== "string") {
          throw new WorkspaceError("invalid_input", `Enter a personal bio of at most ${PROFILE_BIO_MAX} characters.`);
        }
        trimmedBio = input.bio.trim();
        if (trimmedBio.length > PROFILE_BIO_MAX) {
          throw new WorkspaceError("invalid_input", `Enter a personal bio of at most ${PROFILE_BIO_MAX} characters.`);
        }
      }

      const updated = await repository.updateUserProfile(userId, {
        ...(trimmedName !== undefined ? { name: trimmedName, nameCustomized: true } : {}),
        ...(trimmedBio !== undefined ? { bio: trimmedBio } : {}),
      });
      if (!updated) {
        throw new WorkspaceError("not_found", "Account profile was not found.");
      }
      const profile = await repository.userProfile(userId);
      if (!profile) {
        throw new WorkspaceError("not_found", "Account profile was not found.");
      }
      const fields: ("name" | "bio")[] = [];
      if (trimmedName !== undefined) fields.push("name");
      if (trimmedBio !== undefined) fields.push("bio");
      await events?.publish(context, accountEvents.profileChanged.type, { account: userId, fields }, { subject: userId });
      return {
        id: profile.id,
        name: profile.name,
        ...(profile.email !== undefined ? { email: profile.email } : {}),
        ...(profile.picture !== undefined ? { picture: profile.picture } : {}),
        ...(profile.bio ? { bio: profile.bio } : {}),
        nameCustomized: profile.nameCustomized,
        avatarCustomized: profile.avatarCustomized,
      } satisfies ProfileView;
    }),

    capability<SetAvatarInput>(accountCapabilities.setAvatar, async (input, context) => {
      const userId = requireInPerson(context, "change your profile photo");
      const policy = await policyOf(context.workspace);
      if (!policy.canEditAvatar) {
        throw new WorkspaceError("forbidden", "Your organization manages profile photos centrally.");
      }
      const avatar = await saveAvatar(userId, input);
      await events?.publish(context, accountEvents.profileChanged.type, { account: userId, fields: ["avatar"] }, { subject: userId });
      return avatar;
    }),

    capability<Record<string, never>>(accountCapabilities.removeAvatar, async (_input, context) => {
      const userId = requireInPerson(context, "remove your profile photo");
      const policy = await policyOf(context.workspace);
      if (!policy.canEditAvatar) {
        throw new WorkspaceError("forbidden", "Your organization manages profile photos centrally.");
      }
      const removed = await repository.atomically(store => store.removeUserAvatar(userId));
      if (!removed) {
        throw new WorkspaceError("not_found", "Account profile was not found.");
      }
      await events?.publish(context, accountEvents.profileChanged.type, { account: userId, fields: ["avatar"] }, { subject: userId });
      return {
        userId,
        avatarCustomized: false,
      } satisfies AvatarView;
    }),

    capability<Record<string, never>>(personalOnboardingCapabilities.get, async (_input, context) => {
      const userId = requirePerson(context);
      const stored = await repository.personalOnboarding(context.workspace, userId);
      return buildOnboardingView(context.workspace, userId, stored);
    }),

    capability<{ step: PersonalOnboardingStep }>(personalOnboardingCapabilities.completeStep, async (input, context) => {
      const userId = requirePerson(context);
      if (!(personalOnboardingSteps as readonly string[]).includes(input.step)) {
        throw new WorkspaceError("invalid_input", "Choose one of profile, agent, or skills.");
      }
      const current = await repository.personalOnboarding(context.workspace, userId);
      const done = new Set<PersonalOnboardingStep>(current?.completedSteps ?? []);
      done.add(input.step);
      const completedSteps = personalOnboardingSteps.filter((step) => done.has(step));
      const nextState = current?.state === "completed" || completedSteps.length === personalOnboardingSteps.length
        ? "completed"
        : "in_progress";
      const next: StoredPersonalOnboarding = {
        workspace: context.workspace,
        userId,
        state: nextState,
        completedSteps,
        updatedAt: clock(),
      };
      await repository.putPersonalOnboarding(next);
      await events?.publish(
        context,
        personalOnboardingChanged.type,
        { userId, state: next.state, completedSteps: next.completedSteps, step: input.step },
        { subject: userId },
      );
      return buildOnboardingView(context.workspace, userId, next);
    }),

    capability<Record<string, never>>(personalOnboardingCapabilities.finish, async (_input, context) => {
      const userId = requirePerson(context);
      const current = await repository.personalOnboarding(context.workspace, userId);
      const completedSteps = personalOnboardingSteps.filter((step) => (current?.completedSteps ?? []).includes(step));
      const next: StoredPersonalOnboarding = {
        workspace: context.workspace,
        userId,
        state: "completed",
        completedSteps,
        updatedAt: clock(),
      };
      await repository.putPersonalOnboarding(next);
      await events?.publish(
        context,
        personalOnboardingChanged.type,
        { userId, state: next.state, completedSteps: next.completedSteps },
        { subject: userId },
      );
      return buildOnboardingView(context.workspace, userId, next);
    }),

    capability<Record<string, never>>(personalOnboardingCapabilities.defer, async (_input, context) => {
      const userId = requirePerson(context);
      const current = await repository.personalOnboarding(context.workspace, userId);
      const completedSteps = personalOnboardingSteps.filter((step) => (current?.completedSteps ?? []).includes(step));
      const next: StoredPersonalOnboarding = {
        workspace: context.workspace,
        userId,
        state: "deferred",
        completedSteps,
        updatedAt: clock(),
      };
      await repository.putPersonalOnboarding(next);
      await events?.publish(
        context,
        personalOnboardingChanged.type,
        { userId, state: next.state, completedSteps: next.completedSteps },
        { subject: userId },
      );
      return buildOnboardingView(context.workspace, userId, next);
    }),
  ];

  function serve(context: ServerContext) {
    const { app, allow } = context;

    // Authenticated user avatar delivery with strict active-organization isolation.
    app.get<{ Params: { userId: string } }>(`${accountRoutes.avatar}/:userId`, {
      preHandler: allow("read"),
      schema: {
        summary: "Read a member's profile avatar",
        description: "Serves stored raster avatar bytes for the signed-in caller or a member sharing an active organization with them.",
        tags: ["identity"],
        params: { type: "object", required: ["userId"], properties: { userId: { type: "string", minLength: 1 } } },
      },
    }, async (request, reply) => {
      const principal = request.principal!;
      const targetUserId = request.params.userId;
      if (principal.user.id !== targetUserId) {
        const [callerOrgs, targetOrgs] = await Promise.all([
          memberships.of(principal.user.id),
          memberships.of(targetUserId),
        ]);
        const callerOrgIds = new Set(callerOrgs.map((org) => org.id));
        if (!targetOrgs.some((org) => callerOrgIds.has(org.id))) {
          return reply.header("Cache-Control", "no-store").code(404).send({ message: "Avatar not found." });
        }
      }
      const avatar = await repository.userAvatar(targetUserId);
      if (!avatar) {
        return reply.header("Cache-Control", "no-store").code(404).send({ message: "Avatar not found." });
      }
      const etag = `"${avatar.sha256}"`;
      reply.header("ETag", etag);
      reply.header("Cache-Control", "private, max-age=86400");
      reply.header("X-Content-Type-Options", "nosniff");
      if (request.headers["if-none-match"] === etag) {
        return reply.code(304).send();
      }
      return reply.type(avatar.mediaType).send(Buffer.from(avatar.data));
    });

    // Authenticated self-profile + effective edit policy read helper for the account panel and onboarding UI.
    app.get(PROFILE_ROUTE, {
      preHandler: allow("read"),
      schema: {
        summary: "Read caller's profile and self-edit policy",
        description: "Returns the signed-in caller's profile fields, customization flags, and effective organization self-edit permissions.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const principal = request.principal!;
      const workspace = principal.workspace!.id;
      const [profile, policy] = await Promise.all([
        repository.userProfile(principal.user.id),
        policyOf(workspace),
      ]);
      return reply.send({
        id: profile?.id ?? principal.user.id,
        name: profile?.name ?? principal.user.name,
        ...(profile?.email ?? principal.user.email ? { email: profile?.email ?? principal.user.email } : {}),
        ...(profile?.picture ?? principal.user.picture ? { picture: profile?.picture ?? principal.user.picture } : {}),
        ...(profile?.bio ? { bio: profile.bio } : {}),
        nameCustomized: profile?.nameCustomized ?? false,
        avatarCustomized: profile?.avatarCustomized ?? false,
        canEditName: policy.canEditName,
        canEditAvatar: policy.canEditAvatar,
      });
    });
  }

  return { capabilities, serve, effectivePolicy: policyOf };
}
