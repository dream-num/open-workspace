import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer as httpServer } from "node:http";

interface Entry { pid: string; words: string; resource?: string; version?: number; revision?: string; module?: string; type?: string }

/** An isolated OpenSearch HTTP protocol fixture. It records requests without retaining credentials. */
export async function searchCluster() {
  const docs = new Map<string, Entry>(), received: { method: string; path: string; body: string }[] = [];
  let exists = false, offline = false;
  let pause: (() => Promise<void>) | undefined;
  const server = httpServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture"), path = url.pathname.split("/").filter(Boolean);
    const chunks: Buffer[] = [];
    for await (const bytes of req) chunks.push(Buffer.from(bytes));
    const body = Buffer.concat(chunks).toString();
    received.push({ method: req.method!, path: url.pathname, body });
    const send = (status: number, result: unknown = {}) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(result)); };
    if (offline) return send(503);
    if (req.headers.authorization !== "Bearer fixture-search-key") return send(401);
    if (!path.length) return send(200, { version: { distribution: "opensearch" } });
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
      await pause?.();
      const { size, search_after: after } = JSON.parse(body);
      const words = String(query.bool.must[0].match.words).split(" ");
      const selections = [...docs.values()].filter(entry => query.bool.filter.every((filter: { term: Partial<Entry> }) =>
        Object.entries(filter.term).every(([name, value]) => entry[name as keyof Entry] === value)));
      const hits = selections.map(entry => ({ _id: entry.pid, _source: { revision: entry.revision }, sort: [entry.words.split(" ").filter(w => words.includes(w)).length, entry.pid] as [number, string] }))
        .filter(hit => hit.sort[0] && (!after || hit.sort[0] < after[0] || hit.sort[0] === after[0] && hit._id > after[1]))
        .sort((a, b) => b.sort[0] - a.sort[0] || a._id.localeCompare(b._id)).slice(0, size);
      return send(200, { hits: { hits } });
    }
    return send(404);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { docs, received, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, online: (value: boolean) => { offline = !value; },
    holdRank() {
      const started = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
      pause = async () => { started.resolve(); await released.promise; };
      return { started: started.promise, release: () => { pause = undefined; released.resolve(); } };
    },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
