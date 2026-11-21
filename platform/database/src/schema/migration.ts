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
}
