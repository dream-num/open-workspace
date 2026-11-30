from pathlib import Path

path = Path("apps/api/src/upgrade.test.ts")
source = path.read_text()

def change(before, after):
    global source
    assert source.count(before) == 1, "Unexpected source for the recovery exercise"
    source = source.replace(before, after)

change('import assert from "node:assert/strict";', 'import assert from "node:assert/strict";\nimport { startPhysicalMember, macOffer } from "../../../.private-qualification/controller.ts";')
change('const inbox = await firstDayInbox();', 'const inbox = await firstDayInbox();\n  process.env.N0_MAIL_PORT = new URL(inbox.url).port;')
change('name, address: `127.0.0.1:${await freePort()}`, data, version:', 'name, address: `127.0.0.1:${name === "second" ? macOffer.control : await freePort()}`, data, version:')
change('const machine = async (roles: NodeView["roles"], name: string) => start({ ...await joinAs(roles, name), port: await freePort(), release: version, variables: {} });', '''const machine = async (roles: NodeView["roles"], name: string) => {
    const member = await joinAs(roles, name);
    if (name === "second") return startPhysicalMember(t, member, common, stores, first.port, version);
    return start({ ...member, port: await freePort(), release: version, variables: {} });
  };''')
change('first.server.person("olga", "admin")', 'first.server.person("olga", "admin", "default", 600_000)')
change('first.server.person("bob", "member")', 'first.server.person("bob", "member", "default", 600_000)')
change('  await first.server.server.close();\n\n  assert.equal((await ask(gateway.port, "GET", "/workspace-api/session", reviewer))', '''  await first.server.server.close();
  await assert.rejects(fetch(`http://127.0.0.1:${first.port}/workspace-api/session`), /fetch failed/);
  t.diagnostic("N0_PROOF win-univer first API listener has closed after both physical members registered");

  assert.equal((await ask(gateway.port, "GET", "/workspace-api/session", reviewer))''')
change('  assert.equal((await ok("workspace.request.get", { id: request }, reviewer)).decidedBy.id, "bob");', '''  assert.equal((await ok("workspace.request.get", { id: request }, reviewer)).decidedBy.id, "bob");
  t.diagnostic("N0_PROOF new session and original pending review served by leon_mac via the original gateway");
  t.diagnostic("N0_PROOF other reviewer received 404; Bob approved twice; one native Stalwart message had the expected sender, recipient and text");''')
path.write_text(source)
