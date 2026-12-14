import { readFileSync } from "node:fs";

/** Optional Node-API experiment supplied by the benchmark composition only.
 * The index knows opaque keys and numeric socket slots. It never authorizes a write. */
export interface LocalBinding {
  localIndex(): { bind(slot: number, key: string): void; release(slot: number): void };
  localSlots(index: ReturnType<LocalBinding["localIndex"]>, keys: readonly string[]): Uint32Array;
}

export function localCandidates<T>(binding: LocalBinding) {
  const index = binding.localIndex();
  const peers = new Map<number, T>();
  const slots = new Map<T, number>();
  let next = 0;
  return {
    add(peer: T, key: string) {
      let slot = slots.get(peer);
      if (slot === undefined) {
        do { next = (next + 1) >>> 0; } while (peers.has(next));
        slot = next;
        slots.set(peer, slot);
        peers.set(slot, peer);
      }
      index.bind(slot, key);
    },
    remove(peer: T) {
      const slot = slots.get(peer);
      if (slot === undefined) return;
      index.release(slot);
      slots.delete(peer);
      peers.delete(slot);
    },
    select(keys: readonly string[]) {
      const selected: T[] = [];
      for (const slot of binding.localSlots(index, keys)) {
        const peer = peers.get(slot);
        if (peer === undefined) throw new Error("Unknown local live slot.");
        selected.push(peer);
      }
      return selected;
    },
  };
}

// The server compiles without the DOM library. Only these synchronous Node WebAssembly
// operations cross the boundary with engines/live. Each hub owns a separate instance.
interface RouterExports {
  memory: { buffer: ArrayBuffer };
  reserve(bytes: number): number;
  subscribe(token: number): void;
  unsubscribe(token: number): void;
  route(): number;
  route_bounded?(limit: number): number;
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

  function selected(offset: number): T[] {
    const result: T[] = [];
    for (const token of new Uint32Array(engine.memory.buffer, offset, engine.count())) {
      const peer = peers.get(token);
      if (peer) result.push(peer);
    }
    return result;
  }

  function matching(workspace: string, type: string): T[] {
    key(workspace, type);
    return selected(engine.route());
  }

  function candidates(workspace: string, type: string, total: number): T[] | undefined {
    if (!engine.route_bounded) return matching(workspace, type);
    key(workspace, type);
    const offset = engine.route_bounded(Math.ceil(total / 2));
    return offset ? selected(offset) : undefined;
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
  return { update, matching, candidates };
}
