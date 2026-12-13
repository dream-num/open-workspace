import type { MediaEvent, MediaRpc, MediaRpcMethod, MediaTransport } from "@open-workspace/core/media-service";
import { MediaServiceError, type MediaServiceClient } from "./media-client.ts";

/** The binding and transport handles are server-private. Every API can reconstruct routing after a restart. */
const prefix = "edge/";
export const pairId = (origin: string, edge: string) => prefix + origin + "/" + edge;
export function pairOf(id?: string) {
  if (!id?.startsWith(prefix)) return;
  const [, origin, edge, extra] = id.split("/");
  if (origin && edge && origin !== edge && extra === undefined) return { origin, edge };
}
export function eventForOwner(owner: string | undefined, node: string, event: MediaEvent): MediaEvent | undefined {
  const pair = pairOf(owner);
  if (owner === node || pair?.origin === node) return event;
  if (pair?.edge !== node) return;
  if (event.type === "object.closed" && event.kind === "transport") return { ...event, handle: prefix + event.handle };
  return event;
}

type Request<K extends MediaRpcMethod> = MediaRpc[K]["request"];
type Options = Parameters<MediaServiceClient["call"]>[2];
type Invocation = { [K in MediaRpcMethod]: [K, Request<K>, Options?] }[MediaRpcMethod];
const marked = (transport: MediaTransport) => ({ ...transport, transportHandle: prefix + transport.transportHandle });

/** Each RPC is signed independently for its roster-pinned destination. Only the two SFUs see the media. */
export function cascadeClient(origin: MediaServiceClient, edge: MediaServiceClient): MediaServiceClient {
  async function connect(request: Request<"room.create">) {
    const [room, other] = await Promise.all([origin.settled("room.create", request), edge.settled("room.create", request)]);
    const ref = { callId: request.callId, epoch: request.epoch };
    try {
      const [source, receiver] = await Promise.all([origin.call("pipe.offer", ref), edge.call("pipe.offer", ref)]);
      await Promise.all([
        origin.call("pipe.connect", { ...ref, peer: receiver }),
        edge.call("pipe.connect", { ...ref, peer: source }),
      ]);
    } catch (error) {
      // A restarted peer has a new tuple. The survivor cannot rebind its pipe within this epoch.
      if (error instanceof MediaServiceError && (error.code === "conflict" || (error.code === "not_found" && error.subject === "room"))) {
        throw new MediaServiceError("stale_epoch", "The relay pairing changed during placement.");
      }
      throw error;
    }
    return { ...room, bootId: pairId(room.bootId, other.bootId) };
  }

  async function route(...[method, request, options]: Invocation) {
    switch (method) {
      case "room.create": return connect(request);
      case "room.close": {
        const [a, b] = await Promise.all([origin.settled(method, request), edge.settled(method, request)]);
        return { closed: a.closed || b.closed };
      }
      case "node.describe": {
        const [source] = await Promise.all([origin.call(method, request, options), edge.call(method, request, options)]);
        return source;
      }
      case "lease.renew": {
        const [a, b] = await Promise.all([origin.call(method, request, options), edge.call(method, request, options)]);
        return { renewed: Math.min(a.renewed, b.renewed), missing: [...a.missing, ...b.missing] };
      }
      case "operation.get": {
        const first = await origin.call(method, request, options);
        if (first.state !== "unknown") return first;
        const second = await edge.call(method, request, options);
        if (second.state === "done" && second.method === "transport.create") return { ...second, response: marked(second.response as MediaTransport) };
        return second;
      }
      case "transport.create":
        if (request.direction === "recv") return marked(await edge.settled(method, request));
        return origin.settled(method, request);
      case "transport.connect":
      case "transport.restartIce":
      case "transport.close":
        if (request.transportHandle.startsWith(prefix)) {
          return edge.call(method, { ...request, transportHandle: request.transportHandle.slice(prefix.length) }, options);
        }
        if (method === "transport.close") {
          const [result] = await Promise.all([origin.call(method, request, options), edge.call("pipe.detach", request, options)]);
          return result;
        }
        return origin.call(method, request, options);
      case "consumer.create": {
        if (!request.transportHandle.startsWith(prefix)) throw new MediaServiceError("invalid_request", "Missing receiver route.");
        const receiver = { ...request, transportHandle: request.transportHandle.slice(prefix.length) };
        // A warm edge handles subscriptions locally. Only an absent mirror needs a signed origin round trip.
        try {
          return await edge.settled(method, receiver);
        } catch (error) {
          if (!(error instanceof MediaServiceError && error.code === "not_found" && error.subject === "producer")) throw error;
        }
        const { callId, epoch, producerHandle } = request;
        const track = await origin.call("pipe.export", { callId, epoch, producerHandle }, options);
        await edge.call("pipe.import", { callId, epoch, track }, options);
        return edge.settled(method, receiver);
      }
      case "consumer.resume":
      case "consumer.close": return edge.call(method, request, options);
      case "endpoint.close": {
        const [a, b] = await Promise.all([origin.call(method, request, options), edge.call(method, request, options)]);
        return { closed: a.closed + b.closed };
      }
      case "producer.close": {
        const [result] = await Promise.all([origin.call(method, request, options), edge.call(method, request, options)]);
        return result;
      }
      case "entry.close": {
        const [result] = await Promise.all([
          origin.call(method, request, options),
          edge.call("pipe.detach", { ...request, transportHandle: request.entryHandle }, options),
        ]);
        return result;
      }
      case "producer.create":
      case "exit.create":
      case "entry.create": return origin.settled(method, request);
      default: return origin.call(method, request, options);
    }
  }
  // TypeScript loses the method-to-result relation when narrowing the discriminated tuple above.
  return { call: route as MediaServiceClient["call"], settled: route as MediaServiceClient["settled"] };
}
