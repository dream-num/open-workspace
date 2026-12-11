import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer as httpServer } from "node:http";

interface Entry { pid: string; words: string; resource?: string; version?: number; revision?: string; module?: string; type?: string;
  acl_tokens?: string[]; labels?: string[]; entity_ids?: string[]; entity_types?: string[] }

/** An isolated OpenSearch HTTP protocol fixture. It records requests without retaining credentials. */
export async function searchCluster(credential = "fixture-search-key") {
  const docs = new Map<string, Entry>(), received: { method: string; path: string; body: string }[] = [];
  let exists = false, offline = false;
  let pause: { step: "rank" | "root"; wait(): Promise<void> } | undefined;
  const server = httpServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture"), path = url.pathname.split("/").filter(Boolean);
    const chunks: Buffer[] = [];
    for await (const bytes of req) chunks.push(Buffer.from(bytes));
    const body = Buffer.concat(chunks).toString();
    received.push({ method: req.method!, path: url.pathname, body });
    const send = (status: number, result: unknown = {}) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(result)); };
    if (offline) return send(503);
    if (req.headers.authorization !== "Bearer " + credential) return send(401);
    if (!path.length) {
      if (pause?.step === "root") await pause.wait();
      return send(200, { version: { distribution: "opensearch" } });
    }
    if (path.length === 1 && req.method === "PUT") { exists = true; return send(200); }
    if (!exists) return send(404);
    if (req.method === "HEAD") return send(200);
    if (path[1] === "_doc") {
      if (req.method === "DELETE") docs.delete(path[2]); else docs.set(path[2], JSON.parse(body));
      return send(200);
    }
    if (path[1] === "_bulk") {
      const lines = body.trim().split("\n");
      for (let i = 0; i < lines.length; i += 2) {
        const write = JSON.parse(lines[i]).index, doc = JSON.parse(lines[i + 1]);
        if (write.version >= (docs.get(write._id)?.version ?? 0)) docs.set(write._id, doc);
      }
      return send(200, { errors: false });
    }
    const query = JSON.parse(body).query;
    if (path[1] === "_delete_by_query") {
      const [group, range] = query.bool.filter;
      for (const [id, entry] of docs) if (entry.resource === group.term.resource && entry.version! < range.range.version.lt) docs.delete(id);
      return send(200, { failures: [], version_conflicts: 0 });
    }
    if (path[1] === "_search") {
      if (query.term) return send(200, { hits: { hits: docs.has(query.term.pid) ? [{ _id: query.term.pid }] : [] } });
      if (pause?.step === "rank") await pause.wait();
      const { size, search_after: after } = JSON.parse(body);
      const words = query.bool.must[0]?.match.words.split(" ");
      const matches = (entry: Entry) => (filter: { term?: Partial<Entry>; terms?: Record<string, string[]> }) =>
        Object.entries(filter.term ?? {}).every(([name, value]) => entry[name as keyof Entry] === value) &&
        Object.entries(filter.terms ?? {}).every(([name, values]) => values.some(value => (entry[name as keyof Entry] as string[])?.includes(value)));
      const selections = [...docs.values()].filter(entry => query.bool.filter.every(matches(entry)) && !query.bool.must_not.some(matches(entry)));
      const hits = selections.map(entry => ({ _id: entry.pid, _source: { revision: entry.revision }, sort: [words ? entry.words.split(" ").filter(w => words.includes(w)).length : 1, entry.pid] as [number, string] }))
        .filter(hit => hit.sort[0] && (!after || hit.sort[0] < after[0] || hit.sort[0] === after[0] && hit._id > after[1]))
        .sort((a, b) => b.sort[0] - a.sort[0] || a._id.localeCompare(b._id)).slice(0, size);
      return send(200, { hits: { hits } });
    }
    return send(404);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { docs, received, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, online: (value: boolean) => { offline = !value; },
    hold(step: "rank" | "root") {
      let begin!: () => void, resume!: () => void;
      const started = new Promise<void>(resolve => { begin = resolve; });
      const released = new Promise<void>(resolve => { resume = resolve; });
      pause = { step, async wait() { begin(); await released; } };
      return { started, release: () => { pause = undefined; resume(); } };
    },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
