import { after } from "node:test";
import { formsRepositoryTests } from "@open-workspace/forms-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { openPostgres } from "./database.ts";
import { postgresFiles } from "./files.ts";
import { postgresForms } from "./forms.ts";

let pg: Promise<TestPostgres> | undefined;
after(async () => { await (await pg)?.stop(); });

formsRepositoryTests("postgresForms", async () => {
  pg ??= startTestPostgres();
  const url = await (await pg).database();
  const db = await openPostgres(url, workspaceMigrations);
  const files = postgresFiles(db);
  return {
    repo: postgresForms(db),
    async seedFiles({ formFileId, baseFileId, sheetFileId, uploadFileId }) {
      const now = 1_796_520_000_000;
      await files.put("default", "ada", { id: formFileId, name: "Form", kind: "form", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: baseFileId, name: "Form (Responses)", kind: "base", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: sheetFileId, name: "Form (Sheet)", kind: "sheet", parentId: null, createdAt: now, modifiedAt: now });
      await files.put("default", "ada", { id: uploadFileId, name: "doc.pdf", kind: "upload", parentId: null, createdAt: now, modifiedAt: now, mediaType: "application/pdf", size: 1024 });
    },
    async close() {
      await db.close();
    },
  };
});
