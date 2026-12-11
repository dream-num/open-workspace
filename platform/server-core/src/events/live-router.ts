import { readFileSync } from "node:fs";

// The server compiles without the DOM library. Only these synchronous Node WebAssembly
// operations cross the boundary with engines/live. Each hub owns a separate instance.
interface RouterExports {
  memory: { buffer: ArrayBuffer };
  reserve(bytes: number): number;
  subscribe(token: number): void;
  unsubscribe(token: number): void;
  route(): number;
  count(): number;
}

interface Wasm {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object) => { exports: RouterExports };
}

/** The index suggests peers. The hub always checks the organization, subscription and current access again. */
export function createLiveRouter<T extends { workspace: string; types: Set<string> }>(artifact: string | Uint8Array) {
  const { WebAssembly } = globalThis as unknown as { WebAssembly: Wasm };
  const bytes = typeof artifact === "string" ? readFileSync(artifact) : artifact;
  const engine = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  if (!(engine.memory?.buffer instanceof ArrayBuffer) ||
    [engine.reserve, engine.subscribe, engine.unsubscribe, engine.route, engine.count].some(fn => typeof fn !== "function")) {
    throw new Error("WORKSPACE_LIVE_ROUTER requires a compatible live routing module.");
  }
  const peers = new Map<number, T>();
  const tokens = new Map<T, number>();
  let next = 0;

  function key(workspace: string, type: string) {
    const bytes = Buffer.from(`${workspace}\0${type}`);
    const offset = engine.reserve(bytes.length);
    // reserve and route can grow memory. A view made before either call may be detached.
    new Uint8Array(engine.memory.buffer, offset, bytes.length).set(bytes);
  }

  function update(peer: T, types: Set<string>) {
    let token = tokens.get(peer);
    if (token === undefined) {
      if (!types.size) return;
      do { next = (next + 1) >>> 0; } while (peers.has(next));
      token = next;
      tokens.set(peer, token);
      peers.set(token, peer);
    }
    for (const pattern of peer.types) {
      if (types.has(pattern)) continue;
      key(peer.workspace, pattern);
      engine.unsubscribe(token);
    }
    for (const pattern of types) {
      if (peer.types.has(pattern)) continue;
      key(peer.workspace, pattern);
      engine.subscribe(token);
    }
    if (!types.size) {
      peers.delete(token);
      tokens.delete(peer);
    }
  }

  function matching(workspace: string, type: string): T[] {
    key(workspace, type);
    const offset = engine.route();
    const result: T[] = [];
    for (const token of new Uint32Array(engine.memory.buffer, offset, engine.count())) {
      const peer = peers.get(token);
      if (peer) result.push(peer);
    }
    return result;
  }

  // Exercise the ABI before accepting any sockets.
  key("probe", "*");
  engine.subscribe(1);
  key("probe", "live.probe.created");
  const offset = engine.route();
  if (engine.count() !== 1 || new Uint32Array(engine.memory.buffer, offset, 1)[0] !== 1) {
    throw new Error("WORKSPACE_LIVE_ROUTER failed its routing check.");
  }
  key("probe", "*");
  engine.unsubscribe(1);
  return { update, matching };
}
