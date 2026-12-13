import type { MediaPipePeer, MediaPipeTrack, MediaDtlsParameters, MediaExitTarget, MediaIceCandidate, MediaIceParameters, MediaNodeNetwork, MediaRtpCapabilities, MediaRtpParameters, MediaSrtpParameters } from "@open-workspace/core/media-service";

/*
 * What the service needs of a media engine (RTC-005): rooms that forward media between transports. mediasoup.ts
 * answers it with mediasoup's Workers, Routers, Transports, Producers and Consumers; the tests answer it with one
 * that forwards nothing. Everything the workspace is promised, who owns an object, which epoch may act, what an
 * operation became, is the registry's (registry.ts) and holds whatever engine is behind it.
 */

export interface EngineProducer {
  readonly id: string;
  readonly kind: "audio" | "video";
  pause(): Promise<void>;
  resume(): Promise<void>;
  close(): void;
}
export interface EngineConsumer {
  /** Local status only. Reading the last layer notification must not poll a worker on every sample. */
  readonly layers?: { selected?: number; preferred?: number; scores: readonly number[] };
  readonly id: string;
  readonly kind: "audio" | "video";
  readonly rtpParameters: MediaRtpParameters;
  resume(): Promise<void>;
  close(): void;
}
export interface EngineTransport {
  readonly id: string;
  readonly iceParameters: MediaIceParameters;
  readonly iceCandidates: MediaIceCandidate[];
  readonly dtlsParameters: MediaDtlsParameters;
  connect(dtlsParameters: MediaDtlsParameters): Promise<void>;
  restartIce(): Promise<MediaIceParameters>;
  produce(options: { kind: "audio" | "video"; rtpParameters: MediaRtpParameters; paused: boolean }): Promise<EngineProducer>;
  /** Always paused: the receiver resumes it once it can receive (RTC-030). */
  consume(options: { producer: EngineProducer; rtpCapabilities: MediaRtpCapabilities }): Promise<EngineConsumer>;
  close(): void;
}
/** A track sent out of the room to a recorder (R5; RTC-038): a plain transport and a consumer, paused when made. */
export interface EngineExit {
  /** The sender's local SRTP parameters; returned only to the authenticated workspace for its recorder. */
  readonly sendSrtp?: MediaSrtpParameters;
  readonly id: string;
  readonly kind: "audio" | "video";
  readonly rtpParameters: MediaRtpParameters;
  /** Starts sending; a video exit asks the sender for a key frame, so that the recorder's file starts with a picture. */
  resume(): Promise<void>;
  close(): void;
}
/** An agent's voice brought into the room from the call voice service (MA3; AGH-120): a plain transport and an audio producer. */
export interface EngineEntry {
  readonly id: string;
  readonly producer: EngineProducer;
  readonly target: MediaExitTarget;
  readonly sendSrtp?: MediaSrtpParameters;
  close(): void;
}
export interface EnginePipe {
  offer: MediaPipePeer;
  connect(peer: MediaPipePeer): Promise<void>;
  export(id: string): Promise<EngineConsumer>;
  import(track: MediaPipeTrack): Promise<EngineProducer>;
}
export interface EngineRoom {
  createPipe?(): Promise<EnginePipe>;
  readonly rtpCapabilities: MediaRtpCapabilities;
  /** `closed` is called when the transport ends without the service asking: the peer's DTLS closed. */
  createTransport(closed: (reason: string) => void, receiveWorker?: number): Promise<EngineTransport>;
  /** Only engines with an internal cross-worker forwarding path accept another receive worker. */
  readonly multipleWorkers?: boolean;
  /** Whether a receiver with these capabilities can use what the producer sends. Nothing transcodes (RTC-031). */
  canConsume(producer: EngineProducer, rtpCapabilities: MediaRtpCapabilities): boolean;
  /**
   * Sends a producer's RTP to `target` from a plain transport, without comedia: nothing has to come back for it to
   * send (RTC-038). With SRTP the exit returns its local sender key. Optional: an engine without it makes no exits.
   */
  createExit?(options: { producer: EngineProducer; target: MediaExitTarget; srtp?: MediaSrtpParameters }): Promise<EngineExit>;
  /**
   * Receives audio RTP from `source` on a plain transport without comedia, and publishes it as a producer on the room
   * (MA3; AGH-120). Optional: an engine without it makes no entries.
   */
  createEntry?(options: { source: MediaExitTarget; kind: "audio"; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters }): Promise<EngineEntry>;
  close(): void;
}
export interface MediaEngine {
  readonly name: string;
  readonly version: string;
  readonly workers: number;
  /** A failed subprocess cannot own another router until the service restarts. */
  available?(worker: number, receiving: boolean): boolean;
  /** Where browsers reach its media ports, for the deployment's checks (RTC-033, RTC-050). */
  readonly network?: MediaNodeNetwork;
  /** Makes a room on the worker of that index. `lost` is called when it ends without the service asking: its worker died. */
  createRoom(worker: number, lost: (reason: string) => void, reservePipe?: (worker: number) => () => void): Promise<EngineRoom>;
  close(): Promise<void>;
}

/** An engine's refusal that the caller caused: bad RTP or DTLS parameters. Anything else it throws is the service's failure. */
export class EngineRefusal extends Error {}
