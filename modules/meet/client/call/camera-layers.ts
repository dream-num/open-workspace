import type { TrackSource } from "@open-workspace/core/call";
import type { types } from "mediasoup-client";

/** Protect speech and screen content when the meeting camera competes on the same transport. */
export function priorityProfile() {
  return { encodings: [{ priority: "high" as const, networkPriority: "high" as const }] };
}

/** Keep the exact profile negotiated with the router. A missing H.264 match leaves VP8 available.
 * Start with enough estimated bandwidth to open the HD layer. Congestion control can still lower it.
 */
export function cameraProfile(source: TrackSource, handler: string, codecs: types.RtpCodecCapability[] | undefined,
  capture: MediaTrackSettings, cores: number) {
  if (source !== "camera" || handler !== "Chrome111" || !(cores >= 6)) return;
  if (Math.min(capture.width ?? 0, capture.height ?? 0) < 720) return;
  const h264 = codecs?.find(codec => codec.mimeType.toLowerCase() === "video/h264" && codec.parameters?.["packetization-mode"] === 1);
  const codec = h264 ?? codecs?.find(codec => codec.mimeType.toLowerCase() === "video/vp8");
  if (!codec) return;
  return {
    codec, codecOptions: { videoGoogleStartBitrate: h264 ? 1500 : 1000 },
    encodings: [
      // Eight simultaneous gallery thumbnails share the remaining decode and network budget.
      h264 ? { scaleResolutionDownBy: 8, maxFramerate: 5, maxBitrate: 60_000 }
        : { scaleResolutionDownBy: 4, maxFramerate: 15, maxBitrate: 150_000 },
      // Bound H.264 bursts to the startup estimate without imposing a floor on a congested sender.
      { scaleResolutionDownBy: 1, maxFramerate: 30, maxBitrate: h264 ? 1_500_000 : 2_500_000 },
    ],
  };
}
