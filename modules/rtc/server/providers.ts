import { SIGNALING_PROTOCOL } from "@open-workspace/core/call-signaling";
import { MEDIA_RPC } from "@open-workspace/core/media-service";

/*
 * The media providers this module can bind calls to, and what each one declares (R8; RTC-003, RTC-005, RAT-02).
 *
 * A provider is a media service the workspace reaches at an address over the workspace's own media protocol
 * (platform/core/src/media-service.ts): the control plane in this process never forwards media, and the service never
 * decides who may do what. Another engine, one in Rust for instance, is another service speaking the same protocol,
 * so connecting it is configuration: its address, its secret and its region. What a service actually runs is what it
 * answers to `node.describe`, which the deployment's check shows.
 *
 * Interoperation is declared, never assumed. A call is carried on the workspace's own signaling protocol; a call card
 * in a conversation whose text a Matrix server carries does not let other Matrix clients join it, and nothing here
 * speaks SIP or the telephone network. A provider that does more says so here, with what it reaches.
 */

export interface RtcProviderDescription {
  /** The value of `rtc.provider`. */
  id: string;
  name: string;
  /** What a device and the workspace say to each other, and what the workspace and the media service say. */
  protocols: { signaling: string; media: number };
  /** What a call carries through it. */
  media: ("audio" | "video" | "screen")[];
  /** The outside clients and networks that can join its calls. Empty: only the workspace's own clients. */
  interoperation: string[];
  /** Where the media is forwarded: never in the API's process (RTC-003). */
  runs: "media-service";
}

export const rtcProviders: readonly RtcProviderDescription[] = [{
  id: "mediasoup", name: "Media service (mediasoup)", protocols: { signaling: SIGNALING_PROTOCOL, media: MEDIA_RPC.version },
  media: ["audio", "video", "screen"], interoperation: [], runs: "media-service",
}];

export const providerSchema = {
  type: "object", required: ["id", "name", "protocols", "media", "interoperation", "runs"],
  description: "The media provider calls are bound to, with what it declares.",
  properties: {
    id: { type: "string", description: "The provider's id, the value of rtc.provider." },
    name: { type: "string" },
    protocols: { type: "object", required: ["signaling", "media"], properties: {
      signaling: { type: "string", description: "The signaling protocol devices speak with the workspace." },
      media: { type: "integer", description: "The version of the protocol the workspace speaks with the media service." },
    } },
    media: { type: "array", items: { enum: ["audio", "video", "screen"] } },
    interoperation: { type: "array", items: { type: "string" }, description: "Outside clients or networks that can join its calls. Empty: only the workspace's own clients; Matrix clients, SIP and the telephone network cannot." },
    runs: { enum: ["media-service"], description: "Where media is forwarded: in a media service of its own, never in the workspace's API." },
  },
} as const;
