/*
 * A step of a database's schema. Each module's steps are one numbered list, with the statement for each database
 * side by side, so that a step cannot exist in one and be forgotten in the other. A step runs once, in order, and
 * a step that has shipped is never edited.
 */
export interface Migration {
  id: number;
  name: string;
  sqlite: string;
  postgres: string;
  /**
   * A step that removes or renames what an earlier release reads: the second of the two releases a change of the
   * schema is made in (docs/design/cluster.md section 11). `since` is the first release whose code no longer reads
   * it; on PostgreSQL the step runs only once every other machine of the cluster runs that release or a later one.
   */
  removes?: { since: string };
  /**
   * Required on any post-baseline migration that drops or renames a table or column, narrows a column type,
   * adds a required column without a default, or executes destructive DDL from the first trial version onward
   * (BP45, decision 0075). Explains how existing stored rows are carried over (or names the owner approval for
   * intentional deletion) and must be paired with the `migration` PR label.
   */
  dataMigration?: {
    strategy: "backfill" | "copy-table" | "rename" | "owner-approved-delete";
    description: string;
  };
}
