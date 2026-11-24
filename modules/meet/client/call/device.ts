import type { MediaDevice } from "./session.ts";

/*
 * The page's media device: what turns the router's parameters into a WebRTC peer connection (RTC-030, section 2).
 *
 * There is none yet. The engine the requirements name is mediasoup-client (ISC), which matches the mediasoup of
 * services/media and knows each browser's way with SDP; it is a dependency of the workspace's page, declared in the
 * root package.json, which a package of work does not change on its own. Until it is installed the page follows a
 * call over signaling, shows who is in it and who publishes what, and carries no audio or video; it says so.
 *
 * The adapter belongs here and nowhere else: `load` is `Device.load` and `rtpCapabilities`; a transport's `connect`
 * and `produce` events call the handlers and answer them; `consume` answers the consumer's track. It is loaded with
 * `import()`, so that the first script does not carry it.
 */
export async function loadMediaDevice(): Promise<MediaDevice | undefined> {
  return undefined;
}
