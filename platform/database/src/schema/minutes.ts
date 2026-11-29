import type { Migration } from "./migration.ts";

const table = `
  CREATE TABLE minutes_summaries (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    transcript_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, owner_id, transcript_id, source_revision)
  );
`;
export const minutesMigration: Migration = { id: 290, name: "meeting minutes citing an exact transcript revision", sqlite: table, postgres: table };
