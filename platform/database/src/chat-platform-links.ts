import type { PlatformLink, PlatformSpeaker } from "@open-workspace/core/chat-platform";
import type { PlatformLinkAddress } from "@open-workspace/identity-server/chat-platform-repository";

interface SpeakerRow { workspace_id: string; platform: string; speaker_team: string; speaker_user: string }
export interface LinkRow extends SpeakerRow { account_id: string; linked_at: number | string; last_used_at: number | string | null; revoked_at: number | string | null }
export interface AddressRow extends SpeakerRow { expires_at: number | string }

export const speakerKey = (org: string, speaker: PlatformSpeaker) => [org, speaker.platform, speaker.workspace, speaker.user];
const speakerOf = (row: SpeakerRow): PlatformSpeaker => ({ platform: row.platform, workspace: row.speaker_team, user: row.speaker_user });
export const linkRow = (row: LinkRow): PlatformLink => ({
  organization: row.workspace_id, speaker: speakerOf(row), account: row.account_id, linkedAt: Number(row.linked_at),
  ...(row.last_used_at !== null && { lastUsedAt: Number(row.last_used_at) }), ...(row.revoked_at !== null && { revokedAt: Number(row.revoked_at) }),
});
export const addressRow = (row: AddressRow): PlatformLinkAddress => ({ organization: row.workspace_id, speaker: speakerOf(row), expiresAt: Number(row.expires_at) });

export function linkStatements(mark: (index: number) => string) {
  const columns = "workspace_id, platform, speaker_team, speaker_user";
  const values = [1, 2, 3, 4, 5, 6].map(mark).join(", ");
  const speakerAt = (start: number) => columns.split(", ").map((column, i) => `${column} = ${mark(start + i)}`).join(" AND ");
  const list = `SELECT * FROM chat_platform_links WHERE workspace_id = ${mark(1)}`;
  const order = " ORDER BY platform, speaker_team, speaker_user";
  return {
    create: `INSERT INTO chat_platform_links (${columns}, account_id, linked_at) VALUES (${values})
      ON CONFLICT (${columns}) DO UPDATE SET account_id = excluded.account_id, linked_at = excluded.linked_at, last_used_at = NULL, revoked_at = NULL
      WHERE chat_platform_links.revoked_at IS NOT NULL`,
    list: list + order,
    own: list + ` AND account_id = ${mark(2)}` + order,
    use: `UPDATE chat_platform_links SET last_used_at = CASE WHEN last_used_at > ${mark(1)} THEN last_used_at ELSE ${mark(2)} END
      WHERE ${speakerAt(3)} AND revoked_at IS NULL RETURNING *`,
    revoke: `UPDATE chat_platform_links SET revoked_at = ${mark(1)} WHERE ${speakerAt(2)} AND account_id = ${mark(6)} AND revoked_at IS NULL`,
    issue: `INSERT INTO chat_platform_link_addresses (${columns}, token_hash, expires_at) VALUES (${values}) ON CONFLICT (token_hash) DO NOTHING`,
    preview: `SELECT * FROM chat_platform_link_addresses WHERE workspace_id = ${mark(1)} AND token_hash = ${mark(2)} AND expires_at > ${mark(3)}`,
    take: `DELETE FROM chat_platform_link_addresses WHERE ${speakerAt(1)} AND token_hash = ${mark(5)} AND expires_at > ${mark(6)}`,
  };
}
