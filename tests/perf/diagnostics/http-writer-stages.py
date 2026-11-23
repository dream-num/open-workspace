"""Extend the disposable release API checkout with bounded, per-request admission timings."""
from pathlib import Path

def change(file, old, new):
    p = Path(file)
    source = p.read_text()
    assert source.count(old) == 1, (file, old)
    p.write_text(source.replace(old, new))

def use(file, relative, names):
    p = Path(file)
    p.write_text('import { ' + names + ' } from "' + relative + '";\n' + p.read_text())

helper = Path("tests/perf/cat27-http-writer.mts")
helper.write_text('''import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
export const request = new AsyncLocalStorage<{ id: string; projection?: boolean }>();
export function mark(stage: string, onlyProjection = false) {
  const current = request.getStore();
  if (current && (!onlyProjection || current.projection)) channel("cat27.send.phase").publish({ id: current.id, stage, time: Date.now() });
}
export function projecting<T>(work: () => T) {
  const current = request.getStore();
  return current ? request.run({ ...current, projection: true }, work) : work();
}
''')

app = "apps/api/src/server.ts"
identity = "modules/identity/server/index.ts"
settings = "modules/chat/server/settings.ts"
chat = "modules/chat/server/service.ts"
database = "platform/database/src/postgres/database.ts"
for file, names in [(app, "request, mark"), (identity, "mark"), (settings, "mark"), (chat, "projecting")]:
    use(file, "../../../tests/perf/cat27-http-writer.mts", names)
use(database, "../../../../tests/perf/cat27-http-writer.mts", "mark")

anchor = '  app.addHook("onRequest", async (request, reply) => { reply.header("x-request-id", request.id); });'
change(app, anchor, '''  app.addHook("onRequest", (incoming, _reply, done) => {
    if (incoming.raw.url === "/workspace-api/capabilities/chat.message.send") {
      request.run({ id: incoming.id }, () => { mark("fastify"); done(); });
    } else done();
  });
''' + anchor)
change(identity, '      const holder = await holderOf(request);\n      return holder && (await principalOf(holder)).principal;', '''      mark("identifying");
      const holder = await holderOf(request);
      mark("sessionLoaded");
      const principal = holder && (await principalOf(holder)).principal;
      mark("principalBuilt");
      return principal;''')
change(identity, '    const workspaces = await memberships.of(user.id);\n', '    const workspaces = await memberships.of(user.id);\n    mark("workspacesLoaded");\n')
change(settings, 'configured: async (workspace: string) => Boolean(await credentials(workspace)),', '''async configured(workspace: string) {
      mark("checkingConfiguration");
      const configured = Boolean(await credentials(workspace));
      mark("configured");
      return configured;
    },''')
change(chat, 'mark("lockRequested"); return repository.atomically(', 'mark("lockRequested"); return projecting(() => repository.atomically(')
change(chat, 'return result;\n    }); };', 'return result;\n    })); };')
change(database, '    outside();\n    const client = await database.pool.connect();', '    outside();\n    mark("checkout", true);\n    const client = await database.pool.connect();\n    mark("client", true);')
change(database, '      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");', '      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");\n      mark("began", true);')
deploy = "tests/perf/chat-deployment.mts"
change(deploy, '"received", "service", "membership"', '"received", "fastify", "identifying", "sessionLoaded", "workspacesLoaded", "principalBuilt", "checkingConfiguration", "configured", "service", "membership"')
change(deploy, '"lockRequested", "lockAcquired"', '"lockRequested", "checkout", "client", "began", "lockAcquired"')
change(deploy, '    console.log("CHAT_PREPUT_STAGES", JSON.stringify(differences));', '''    console.log("CHAT_PREPUT_STAGES", JSON.stringify(differences));
    for (const [name, interval] of Object.entries(differences)) {
      if (interval.count !== samples.length) console.error("CAT_EXTRA_TIMING_COVERAGE", name, interval.count, samples.length);
    }''')
