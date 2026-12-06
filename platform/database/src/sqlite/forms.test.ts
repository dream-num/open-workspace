import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formsRepositoryTests } from "@open-workspace/forms-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { openDatabase } from "./database.ts";
import { sqliteFiles } from "./files.ts";
import { sqliteForms } from "./forms.ts";

formsRepositoryTests("sqliteForms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-forms-sqlite-"));
  const db = openDatabase(dir, workspaceMigrations);
  const files = sqliteFiles(db);
  return {
    repo: sqliteForms(db),
    async seedFiles({ formFileId, baseFileId, sheetFileId, uploadFileId }) {
      const now = 1_796_520_000_000;
      await files.put("default", "ada", { id: formFileId, name: "Form", kind: "form", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: baseFileId, name: "Form (Responses)", kind: "base", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: sheetFileId, name: "Form (Sheet)", kind: "sheet", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: uploadFileId, name: "doc.pdf", kind: "upload", parentId: null, createdAt: now, modifiedAt: now, mediaType: "application/pdf", size: 1024 });
    },
    async close() {
      db.close();
      removeTestDirectory(dir);
    },
  };
});
