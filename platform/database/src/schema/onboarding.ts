import type { AvatarMediaType } from "@open-workspace/core/accounts";
import type { PersonalOnboardingState, PersonalOnboardingStep } from "@open-workspace/core/setup";
import type {
  AppliedStarterPack,
  StarterPackAppliedResources,
  StarterPackComponent,
  StarterPackId,
  StarterPackStatus,
} from "@open-workspace/core/starter-packs";
import type {
  StoredActivationCode,
  StoredPersonalOnboarding,
  StoredUserAvatar,
  StoredUserProfile,
} from "@open-workspace/identity-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Onboarding redesign schema additions (migrations 695-698, strictly additive, paired SQLite & PostgreSQL):
 * - 695: Self-service profile customization flags on `users` + stored raster avatars (`identity_user_avatars`).
 * - 696: Per-organization personal onboarding state (`identity_personal_onboarding`).
 * - 697: One-time activation codes & links for bulk/CSV employee onboarding (`identity_activation_codes`).
 * - 698: Organization enterprise starter pack applications & created resource tracking (`organization_starter_packs`).
 *
 * Every table with `workspace_id` cascades deletion via `REFERENCES workspaces (id) ON DELETE CASCADE`.
 */

const migration695Sqlite = `
  ALTER TABLE users ADD COLUMN name_customized INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN avatar_customized INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE identity_user_avatars (
    user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const migration695Postgres = `
  ALTER TABLE users ADD COLUMN name_customized BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE users ADD COLUMN avatar_customized BOOLEAN NOT NULL DEFAULT FALSE;
  CREATE TABLE identity_user_avatars (
    user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    media_type TEXT NOT NULL,
    data BYTEA NOT NULL,
    sha256 TEXT NOT NULL,
    updated_at BIGINT NOT NULL
  );
`;

const migration696 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE identity_personal_onboarding (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    completed_steps TEXT NOT NULL DEFAULT '[]',
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX identity_personal_onboarding_user ON identity_personal_onboarding (user_id);
`;

const migration697 = (
  big: "INTEGER" | "BIGINT",
  boolType: "INTEGER NOT NULL DEFAULT 0" | "BOOLEAN NOT NULL DEFAULT FALSE",
) => `
  CREATE TABLE identity_activation_codes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    link_hash TEXT NOT NULL,
    require_employee_id ${boolType},
    issued_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    used_at ${big},
    revoked_at ${big}
  );
  CREATE INDEX identity_activation_codes_workspace_user ON identity_activation_codes (workspace_id, user_id);
  CREATE INDEX identity_activation_codes_code_hash ON identity_activation_codes (code_hash);
  CREATE INDEX identity_activation_codes_link_hash ON identity_activation_codes (link_hash);
`;

const migration698 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE organization_starter_packs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    pack_id TEXT NOT NULL,
    status TEXT NOT NULL,
    components TEXT NOT NULL,
    resources TEXT NOT NULL,
    applied_by TEXT NOT NULL,
    applied_at ${big} NOT NULL,
    removed_at ${big},
    PRIMARY KEY (workspace_id, pack_id)
  );
`;

const migration702 = "ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT '';";

export const onboardingMigrations: readonly Migration[] = [
  {
    id: 695,
    name: "self-service profile customization flags and stored user avatars",
    sqlite: migration695Sqlite,
    postgres: migration695Postgres,
  },
  {
    id: 696,
    name: "per-organization personal onboarding state",
    sqlite: migration696("INTEGER"),
    postgres: migration696("BIGINT"),
  },
  {
    id: 697,
    name: "one-time account activation codes and links",
    sqlite: migration697("INTEGER", "INTEGER NOT NULL DEFAULT 0"),
    postgres: migration697("BIGINT", "BOOLEAN NOT NULL DEFAULT FALSE"),
  },
  {
    id: 698,
    name: "organization enterprise starter pack applications",
    sqlite: migration698("INTEGER"),
    postgres: migration698("BIGINT"),
  },
  {
    id: 702,
    name: "personal profile bio/signature on users",
    sqlite: migration702,
    postgres: migration702,
  },
];

export const identityOnboardingTables = [
  "identity_user_avatars",
  "identity_personal_onboarding",
  "identity_activation_codes",
] as const;

export const organizationStarterPackTables = [
  "organization_starter_packs",
] as const;

/* ---- Row types & mappers shared between SQLite and PostgreSQL ---- */

export interface UserProfileDbRow {
  id: string;
  name: string;
  email: string | null;
  picture: string | null;
  bio?: string | null;
  name_customized: number | boolean;
  avatar_customized: number | boolean;
}

export const userProfileRow = (row: UserProfileDbRow): StoredUserProfile => ({
  id: row.id,
  name: row.name,
  ...(row.email !== null ? { email: row.email } : {}),
  ...(row.picture !== null ? { picture: row.picture } : {}),
  ...(row.bio ? { bio: row.bio } : {}),
  nameCustomized: Boolean(row.name_customized),
  avatarCustomized: Boolean(row.avatar_customized),
});

export interface UserAvatarDbRow {
  user_id: string;
  media_type: string;
  data: Uint8Array | Buffer;
  sha256: string;
  updated_at: number | string;
}

export const userAvatarRow = (row: UserAvatarDbRow): StoredUserAvatar => {
  const bytes = row.data instanceof Uint8Array
    ? new Uint8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength)
    : new Uint8Array(Buffer.from(row.data));
  return {
    userId: row.user_id,
    mediaType: row.media_type as AvatarMediaType,
    data: new Uint8Array(bytes),
    sha256: row.sha256,
    updatedAt: Number(row.updated_at),
  };
};

export interface PersonalOnboardingDbRow {
  workspace_id: string;
  user_id: string;
  state: string;
  completed_steps: string;
  updated_at: number | string;
}

export const personalOnboardingRow = (row: PersonalOnboardingDbRow): StoredPersonalOnboarding => ({
  workspace: row.workspace_id,
  userId: row.user_id,
  state: row.state as PersonalOnboardingState,
  completedSteps: JSON.parse(row.completed_steps) as PersonalOnboardingStep[],
  updatedAt: Number(row.updated_at),
});

export interface ActivationCodeDbRow {
  id: string;
  workspace_id: string;
  user_id: string;
  email: string;
  code_hash: string;
  link_hash: string;
  require_employee_id: number | boolean;
  issued_by: string;
  created_at: number | string;
  expires_at: number | string;
  used_at: number | string | null;
  revoked_at: number | string | null;
}

export const activationCodeRow = (row: ActivationCodeDbRow): StoredActivationCode => ({
  id: row.id,
  workspace: row.workspace_id,
  userId: row.user_id,
  email: row.email,
  codeHash: row.code_hash,
  linkHash: row.link_hash,
  requireEmployeeId: Boolean(row.require_employee_id),
  issuedBy: row.issued_by,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
  ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}),
});

export interface StarterPackDbRow {
  workspace_id: string;
  pack_id: string;
  status: string;
  components: string;
  resources: string;
  applied_by: string;
  applied_at: number | string;
  removed_at: number | string | null;
}

export const starterPackRow = (row: StarterPackDbRow): AppliedStarterPack => ({
  workspace: row.workspace_id,
  packId: row.pack_id as StarterPackId,
  status: row.status as StarterPackStatus,
  components: JSON.parse(row.components) as StarterPackComponent[],
  resources: JSON.parse(row.resources) as StarterPackAppliedResources,
  appliedBy: row.applied_by,
  appliedAt: Number(row.applied_at),
  ...(row.removed_at !== null ? { removedAt: Number(row.removed_at) } : {}),
});
