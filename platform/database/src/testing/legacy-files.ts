/** A populated catalog created before W15 and N1, using only columns available in that schema. */
export const legacyFiles = `
  INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at) VALUES
    ('default', 'team', 'ada', 'project', 'Project', NULL, 1, 2),
    ('default', 'sheet', 'grace', 'sheet', 'Budget', 'team', 1, 2),
    ('default', 'transferred', 'ada', 'project', 'Transferred', NULL, 3, 3),
    ('default', 'upload', 'ada', 'upload', 'Old.txt', 'team', 4, 4);
  INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type) VALUES
    ('default', 'sheet', 'snapshot', '{}', NULL), ('default', 'upload', 'bytes', NULL, 'text/plain');
  UPDATE files SET owner = 'grace' WHERE workspace_id = 'default' AND id = 'transferred';
`;
