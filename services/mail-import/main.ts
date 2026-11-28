import { createImportWorker } from "./server.ts";

const worker = await createImportWorker({ directory: process.env.WORKSPACE_MAIL_IMPORT_DATA ?? "/var/lib/open-workspace-mail-import",
  retentionDays: process.env.WORKSPACE_MAIL_IMPORT_RETENTION_DAYS ? Number(process.env.WORKSPACE_MAIL_IMPORT_RETENTION_DAYS) : undefined,
  token: process.env.WORKSPACE_MAIL_IMPORT_SECRET ?? "", binary: process.env.WORKSPACE_MAIL_IMPORT_BINARY ?? "vandelay" });
worker.server.listen(Number(process.env.PORT ?? 8091), process.env.WORKSPACE_MAIL_IMPORT_HOST ?? "127.0.0.1");
process.once("SIGTERM", () => void worker.close());
process.once("SIGINT", () => void worker.close());
