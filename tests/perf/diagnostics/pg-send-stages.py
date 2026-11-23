"""Add timing measurements to the release probe checkout, before installation."""
from pathlib import Path
import shutil
root = Path.cwd()
def replace(s, old, new):
    assert s.count(old) == 1, old
    return s.replace(old, new)

p = root / "modules/chat/server/service.ts"
s = p.read_text()
start, end = s.index("    async send(context:"), s.index("    async edit(context:")
block = s[start:end]
line = "      const { conversation, member } = await within(context, input.conversation);"
block = replace(block, line, '      const mark = (stage: string) => channel("cat27.send.phase").publish({ id: input.id, stage, time: Date.now() });\n      mark("service");\n'+line+'\n      mark("membership");')
for old, new in [
    ('      const id = input.id', '      mark("permission");\n      const id = input.id'),
    ('      if (existing) {', '      mark("existing");\n      if (existing) {'),
    ('      const draft = ', '      mark("rate");\n      const draft = '),
    ('      let root: StoredMessage', '      mark("draft");\n      let root: StoredMessage'),
    ('      const sent = await provider.send', '      mark("provider");\n      const sent = await provider.send'),
]:
    block = replace(block, old, new)
# Trace the await boundaries without changing the write transaction or the fresh view read.
block = replace(block, '      await projectSent', '      mark("accepted");\n      await projectSent')
final_read = '      return service.message(context, { conversation: conversation.id, message: id });'
pos = block.rindex(final_read)
block = block[:pos] + block[pos:].replace(final_read, '      mark("committed");\n      const view = await service.message(context, { conversation: conversation.id, message: id });\n      mark("view");\n      return view;', 1)
s = s[:start] + block + s[end:]
a, b = s.index("  async function projectSent("), s.index("  function limitRate(")
projection = s[a:b]
projection = replace(projection, '    const { workspace } = conversation;', '    const { workspace } = conversation;\n    const mark = (stage: string) => { if (event.type === "message") channel("cat27.send.phase").publish({ id: event.message.id, stage, time: Date.now() }); };')
projection = replace(projection, 'const apply = (roles: ProjectionDeps["roles"]) => repository.atomically(async (store) => {', 'const apply = (roles: ProjectionDeps["roles"]) => { mark("lockRequested"); return repository.atomically(async (store) => {\n      mark("lockAcquired");')
projection = replace(projection, 'return project(store, { events, roles, now }, fresh, event, context, removal);\n    });', 'const result = await project(store, { events, roles, now }, fresh, event, context, removal);\n      mark("written");\n      return result;\n    }); };')
s = s[:a] + projection + s[b:]
p.write_text('import { channel } from "node:diagnostics_channel";\n' + s)

p = root / "tests/perf/chat-load-stages.mts"
s = p.read_text()
s = replace(s,'  return { times, stop()', '''  channel("cat27.send.phase").subscribe(({ id, stage, time }) => {
    const item = times.get(id);
    if (item) item[stage] = time;
  });
  return { times, stop()''')
p.write_text(s)
p = root / "tests/perf/chat-deployment.mts"
s = p.read_text()
s = replace(s, '  if (times) {', '''  if (times) {
    const phases = ["received", "service", "membership", "permission", "existing", "rate", "draft", "provider", "put", "wire", "response", "accepted", "lockRequested", "lockAcquired", "written", "committed", "view"];
    const differences = Object.fromEntries(phases.slice(1).map((after, i) => {
      const before = phases[i];
      const durations = samples.flatMap(sample => {
        const trace = times.get(sample.id);
        return trace && Number.isFinite(trace[before]) && Number.isFinite(trace[after]) ? [trace[after] - trace[before]] : [];
      });
      return [before+"To"+after, distribution(durations)];
    }));
    console.log("CHAT_PREPUT_STAGES", JSON.stringify(differences));''')
needle = '    console.log("CHAT_DEVICE_REPORT", JSON.stringify({ offsetIntoBurstMs: deviceStarted - since, ...deviceResult }));'
s = replace(s, needle, needle+'\n    await reconcile(samples, rooms, users);')
p.write_text('import { reconcile } from "./chat-reconcile.mts";\n' + s)
shutil.copy(Path(__file__).with_name('chat-reconcile.mts'), root/'tests/perf/chat-reconcile.mts')
