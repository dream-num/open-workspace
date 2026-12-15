/*
 * The previous Insiders build numbered replies v2 and attachments and reactions v3.
 * The SDK now ships all three as v2. Accept only the known layouts before changing
 * a version, so a later SDK's schema cannot be mistaken for this preview.
 */
export function commentLayout(version: number, columns: string[], reactions: string[], engine: "sqlite" | "postgres") {
  const base = ["unit_id", "thread_id", "reply_id", "reply_to_comment_id", "author_user_id", "content",
    engine === "sqlite" ? "mentions_json" : "mentions", "solved", "created_at", "updated_at", "generation"];
  const same = (found: string[], expected: string[]) => found.length === expected.length && expected.every(name => found.includes(name));
  if (version === 2 && !reactions.length && same(columns, base)) return "replies";
  const attachments = engine === "sqlite" ? "attachments_json" : "attachments";
  if (same(columns, [...base, attachments]) && same(reactions, ["unit_id", "reply_id", "emoji", "user_id"])) {
    if (version === 3) return "preview";
    if (version === 2) return "current";
  }
  throw new Error(`Unrecognized Univer comment schema v${version}. No comment data was changed.`);
}
