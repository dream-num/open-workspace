import type { types } from "mediasoup-client";
import type { IceServer, TrackSource } from "@open-workspace/core/call";
import type { MediaDtlsParameters, MediaRtpCapabilities, MediaRtpParameters } from "@open-workspace/core/media-service";
import type { MediaDevice, TransportHandlers } from "./session.ts";

/*
 * The page's media device: what turns the router's parameters into WebRTC peer connections (RTC-030, section 2).
 *
 * The engine is mediasoup-client (ISC), the counterpart of the mediasoup in services/media: it knows each browser's
 * way with SDP, and this adapter is written against its pinned version's own declarations.
 *
 * - It is loaded with `import()` when a call with media starts, never before: the first script does not carry it,
 *   and a call without a media service does not fetch it.
 * - A browser the engine has no handler for, or one without WebRTC, gets no device: the page follows the call and
 *   says that it carries no audio or video.
 * - One device makes two transports, each a peer connection: one to send and one to receive. A transport asks the
 *   session to connect it at the server when it is first used, and a sending one asks it for each producer. Whether
 *   a source is the microphone, the camera or a screen travels with the track as the producer's own data.
 * - Tracks handed in stay the page's. Closing a producer or a transport stops none of them: the page stops what it
 *   captured (call/local.ts), so a track can be published again after the media was set up anew.
 * - Nothing here captures, and nothing is sent that the session did not ask for.
 *
 * Simulcast and bandwidth adaptation are R9's: one encoding per track is sent. TURN servers arrive with the join
 * (R4) and are handed to both transports.
 */

/** What this needs of mediasoup-client: the one call that makes a device for the browser it runs in. */
export interface MediaEngine { Device: { factory(options?: types.DeviceOptions): Promise<types.Device> } }

export interface MediaDeviceOptions {
  /** STUN and TURN servers the join answered (RTC-033). */
  iceServers?: IceServer[];
  /** Loads the engine. A test gives mediasoup-client with its stand-in for a browser. */
  engine?(): Promise<MediaEngine>;
  /** The engine's own options for its device. A test names the handler here. */
  device?: types.DeviceOptions;
}

async function mediasoupClient(): Promise<MediaEngine> {
  if (typeof RTCPeerConnection === "undefined") throw new Error("This browser has no WebRTC.");
  const loaded = await import("mediasoup-client");
  // The package is CommonJS: a bundler hands its exports over by name, another loader as the default export.
  return loaded.Device ? loaded : (loaded as unknown as { default: MediaEngine }).default;
}

/** The device for one call's media session, or nothing where this browser cannot have one. */
export async function loadMediaDevice(options: MediaDeviceOptions = {}): Promise<MediaDevice | undefined> {
  let device: types.Device;
  try {
    device = await (await (options.engine ?? mediasoupClient)()).Device.factory(options.device);
  } catch {
    // No handler for this browser, no WebRTC, or the engine's script could not be fetched.
    return undefined;
  }
  const { iceServers } = options;

  /** A transport's connection is asked of the server the first time the transport is used; a failed one is reported once. */
  function wire(transport: types.Transport, handlers: TransportHandlers) {
    transport.on("connect", ({ dtlsParameters }, done, failed) => {
      handlers.connect(dtlsParameters as unknown as MediaDtlsParameters).then(done, failed);
    });
    // `disconnected` may recover by itself; `failed` does not (R4 restarts ICE instead of setting everything up anew).
    transport.on("connectionstatechange", (state) => { if (state === "failed") handlers.failed(); });
  }
  const optionsOf = (description: { id: string; iceParameters: unknown; iceCandidates: unknown; dtlsParameters: unknown }): types.TransportOptions => ({
    id: description.id,
    iceParameters: description.iceParameters as types.IceParameters,
    iceCandidates: description.iceCandidates as types.IceCandidate[],
    dtlsParameters: description.dtlsParameters as types.DtlsParameters,
    ...(iceServers?.length ? { iceServers } : {}),
  });

  return {
    async load(routerRtpCapabilities) {
      if (!device.loaded) await device.load({ routerRtpCapabilities: routerRtpCapabilities as unknown as types.RtpCapabilities });
      return device.recvRtpCapabilities as unknown as MediaRtpCapabilities;
    },
    canProduce: (kind) => device.loaded && device.canProduce(kind),
    sendTransport(description, handlers) {
      const transport = device.createSendTransport(optionsOf(description));
      wire(transport, handlers);
      transport.on("produce", ({ rtpParameters, appData }, done, failed) => {
        handlers.produce(appData.source as TrackSource, rtpParameters as unknown as MediaRtpParameters).then((id) => done({ id }), failed);
      });
      return {
        async produce(track, source) {
          const producer = await transport.produce({ track, stopTracks: false, appData: { source } });
          return {
            pause: () => producer.pause(),
            resume: () => producer.resume(),
            replace: (next) => producer.replaceTrack({ track: next }),
            close: () => producer.close(),
          };
        },
        close: () => transport.close(),
      };
    },
    recvTransport(description, handlers) {
      const transport = device.createRecvTransport(optionsOf(description));
      wire(transport, handlers);
      return {
        async consume(consumer) {
          const made = await transport.consume({ id: consumer.id, producerId: consumer.producer, kind: consumer.kind, rtpParameters: consumer.rtpParameters as unknown as types.RtpParameters });
          return { track: made.track, close: () => made.close() };
        },
        close: () => transport.close(),
      };
    },
  };
}
