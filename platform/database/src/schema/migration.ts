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
}
