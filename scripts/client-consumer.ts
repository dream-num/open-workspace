// Compiled and run in a temporary consumer project with only the packed client installed.
import { createWorkspaceClient, type ClientOptions } from "@open-workspace/client";

export async function exercise(options: ClientOptions) {
  const client = createWorkspaceClient(options);
  const name = "X3 acceptance folder";
  const first = await client.call("drive.folder.create", { name }, { idempotencyKey: "x3-create-folder" });
  const repeated = await client.call("drive.folder.create", { name }, { idempotencyKey: "x3-create-folder" });
  const second = await client.call("drive.folder.create", { name: name + " two" });
  const page = await client.call("drive.admin.file.search", { query: name, limit: 1 });
  const next = await client.call("drive.admin.file.search", { query: name, limit: 1, after: page[0].id });
  const last = await client.call("drive.admin.file.search", { query: name, limit: 1, after: next[0].id });
  const rows: string[] = [...page, ...next, ...last].map((entry) => entry.id);
  return { first, repeated, second, rows, pageSizes: [page.length, next.length, last.length] };
}

// These calls catch a generated catalog that has accidentally widened to string or unknown.
function checkTypes(client: ReturnType<typeof createWorkspaceClient>) {
  // @ts-expect-error This capability does not exist.
  client.call("drive.folder.unknown", {});
  // @ts-expect-error The folder name is required.
  client.call("drive.folder.create", {});
  // @ts-expect-error A read does not use a command idempotency key.
  client.call("drive.admin.file.search", {}, { idempotencyKey: "unexpected" });
  // @ts-expect-error The cursor is a string.
  client.call("drive.admin.file.search", { after: 2 });
}
