import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { drafts } from "./drafts.ts";
import { memorySites } from "./memory.ts";
import type { SitesRepository } from "./repository.ts";

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => { open = resolve; });
  return { open, waiting };
}

for (const restoring of [false, true]) {
  test(`a ${restoring ? "restore" : "publish"} keeps the address changed before the release transaction`, async () => {
    const repository = memorySites();
    const normal = drafts({ repository });
    const caller: ExecutionContext = {
      workspace: "workspace", actor: { id: "pat", name: "Pat", kind: "person" }, channel: "page", requestId: "site", scopes: ["read", "write"],
    };
    const site = "handbook";
    await normal.change(caller, site, 0, { files: [{ path: "index.html", content: "Handbook" }] }, { bytes: 1024, files: 1 });
    const previous = await normal.publish(caller, site, "Handbook", { version: 1 }, "old-address");
    const before = gate();
    const resume = gate();
    const delayed: SitesRepository = {
      ...repository,
      async atomically(write) {
        before.open();
        await resume.waiting;
        return repository.atomically(write);
      },
    };
    const action = restoring ? { restore: previous.release.id } : { version: 1 };
    const publication = drafts({ repository: delayed }).publish(caller, site, "Handbook", action);
    await before.waiting;
    await normal.settle(caller, site, { address: "new-address" });
    resume.open();
    assert.equal((await publication).address, "new-address");
    assert.equal((await repository.project("workspace", site))?.address, "new-address");
  });
}
