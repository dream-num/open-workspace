import type { Device } from "mediasoup-client";
import type { Consumer, Producer, Transport } from "mediasoup-client/types";
import {
  SIGNALING_PROTOCOL, SIGNALING_VERSION, type CallSnapshot, type JoinAnswer, type ProducerView, type SignalingNotice, type SignalingReply, type TrackSource,
} from "@open-workspace/core/call";

/*
 * A call in the page (R3, R4; RTC-010, RTC-011, RTC-013, RTC-029 to RTC-034): the signaling connection, the mediasoup
 * client's device and transports, the local tracks and the ones received. It holds no rule of its own: the server says
 * who is in the call and what the person may do, and refuses anything else whatever this side sends.
 *
 * - Joining answers the way in: a join grant for one signaling session. The session opens with it, and the snapshot it
 *   answers is what the page draws. A dropped connection joins again with the same endpoint, so no second participant
 *   is made, and sets up its media again; a refreshed page does the same with the endpoint kept for the tab.
 * - Media is set up in the order it needs (RTC-030): the router's capabilities, a send and a receive transport, the
 *   local producers, then a consumer for each track of the others, resumed once it is ready, so no tile stays black.
 * - A transport whose ICE fails is restarted; a new media epoch, after the media service lost the room, sets up
 *   everything again. Each is shown as it is: reconnecting is never hidden.
 * - Camera and screen are tracks of their own. When the browser stops a screen share, its producer closes. A host can
 *   stop the microphone; turning it on again is the person's own act.
 */

export type Phase = "joining" | "waiting" | "denied" | "connecting" | "in-call" | "reconnecting" | "ended" | "removed" | "failed";

export interface RemoteMedia { participant: string; source: TrackSource; track: MediaStreamTrack; paused: boolean }

export interface CallState {
  phase: Phase;
  reason?: string;
  answer?: JoinAnswer;
  snapshot?: CallSnapshot;
  media: { state: "ready" | "not_configured" | "unavailable" | "connecting"; reason?: string };
  mediaEpoch: number;
  local: { audio: boolean; video: boolean; screen: boolean; stream?: MediaStream; screenStream?: MediaStream };
  remote: RemoteMedia[];
  /** A host stopped one of the person's tracks: what, and who. */
  stopped?: { what: string[]; by: string };
  /** What the signaling and the media connections are doing now. */
  connection: "connected" | "reconnecting" | "closed";
}

export interface SessionOptions {
  /** Joins the call, or again with the endpoint kept, and answers the way in. */
  join(endpoint?: string): Promise<JoinAnswer>;
  stream: MediaStream | undefined;
  audio: boolean;
  video: boolean;
  /** Where the endpoint is kept for the tab, so that a refresh comes back to it. */
  keep?: { get(): string | undefined; set(endpoint: string | undefined): void };
  log?(message: string, detail?: unknown): void;
}

let sequence = 0;
const nextId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(sequence++).toString(36)}`;

export class CallSession {
  state: CallState;
  #options: SessionOptions;
  #listeners = new Set<() => void>();
  #ws: WebSocket | undefined;
  #pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  #device: Device | undefined;
  #send: Transport | undefined;
  #recv: Transport | undefined;
  #producers = new Map<TrackSource, { producer: Producer; track: string }>();
  #consumers = new Map<string, Consumer>();
  #consuming = new Set<string>();
  #attempts = 0;
  #closed = false;
  #syncTimer: ReturnType<typeof setTimeout> | undefined;
  #settingUp: Promise<void> | undefined;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.state = {
      phase: "joining", media: { state: "connecting" }, mediaEpoch: 0, remote: [], connection: "closed",
      local: { audio: options.audio, video: options.video, screen: false, ...(options.stream ? { stream: options.stream } : {}) },
    };
  }

  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  getState = () => this.state;
  #set(change: Partial<CallState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.#listeners) listener();
  }

  /** Joins, and opens the session once let in. A person who waits stays waiting until `admitted` is called. */
  async start() {
    try {
      const answer = await this.#options.join(this.#options.keep?.get());
      this.#set({ answer, media: answer.media.state === "ready" ? { state: "connecting" } : answer.media });
      if (answer.admission.outcome === "wait") return this.#set({ phase: "waiting", reason: answer.admission.reason });
      if (answer.admission.outcome === "deny") return this.#set({ phase: "denied", reason: answer.admission.reason });
      this.#options.keep?.set(answer.endpoint);
      await this.#connect(answer);
    } catch (error) {
      this.#set({ phase: "failed", reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A host let the person in, or not: joining again goes in, or says why not. */
  async admitted(yes: boolean) {
    if (this.state.phase !== "waiting") return;
    if (!yes) return this.#set({ phase: "denied" });
    this.#set({ phase: "joining" });
    await this.start();
  }

  #connect(answer: JoinAnswer): Promise<void> {
    return new Promise((resolve, reject) => {
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${scheme}://${location.host}${answer.signaling}`, SIGNALING_PROTOCOL);
      this.#ws = ws;
      this.#set({ phase: this.state.phase === "reconnecting" ? "reconnecting" : "connecting", connection: "reconnecting" });
      ws.onmessage = (event) => this.#receive(String(event.data));
      ws.onclose = () => {
        for (const pending of this.#pending.values()) pending.reject(new Error("The connection closed."));
        this.#pending.clear();
        if (this.#ws === ws) this.#lost();
      };
      ws.onerror = () => reject(new Error("The call's connection could not be opened."));
      ws.onopen = async () => {
        try {
          const opened = await this.#ask("session.open", { grant: answer.grant }) as { snapshot: CallSnapshot; media: { state: CallState["media"]["state"]; reason?: string; mediaEpoch: number; rtpCapabilities: unknown } };
          this.#attempts = 0;
          this.#set({
            phase: "in-call", connection: "connected", snapshot: opened.snapshot, mediaEpoch: opened.media.mediaEpoch,
            media: opened.media.state === "ready" ? { state: "connecting" } : { state: opened.media.state, ...(opened.media.reason ? { reason: opened.media.reason } : {}) },
          });
          if (opened.media.state === "ready") await this.#setUpMedia(opened.media.rtpCapabilities, opened.snapshot.producers);
          resolve();
        } catch (error) {
          // A connection that closed while opening is joined again by #lost; only a refusal on an open one fails the call.
          if (ws.readyState !== WebSocket.OPEN) return resolve();
          reject(error);
          this.#set({ phase: "failed", reason: error instanceof Error ? error.message : String(error) });
        }
      };
    });
  }

  /** The signaling connection dropped without the call ending: join again with the same endpoint, waiting longer each time. */
  #lost() {
    if (this.#closed || ["ended", "removed", "denied", "failed"].includes(this.state.phase)) return;
    this.#teardownMedia();
    this.#set({ phase: "reconnecting", connection: "reconnecting" });
    const delay = Math.min(5_000, 500 * 2 ** this.#attempts++);
    setTimeout(async () => {
      if (this.#closed) return;
      try {
        const answer = await this.#options.join(this.state.answer?.endpoint);
        if (answer.admission.outcome !== "admit") return this.#set({ phase: answer.admission.outcome === "wait" ? "waiting" : "denied", answer });
        this.#set({ answer });
        await this.#connect(answer);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "precondition_failed") return this.#set({ phase: "ended" });
        if (code === "forbidden" || code === "not_found") return this.#set({ phase: "removed", reason: (error as Error).message });
        this.#lost();
      }
    }, delay);
  }

  #ask(method: string, payload: Record<string, unknown> = {}, creates = false): Promise<unknown> {
    const ws = this.#ws;
    const answer = this.state.answer;
    if (!ws || ws.readyState !== WebSocket.OPEN || !answer) return Promise.reject(new Error("The call is not connected."));
    const requestId = nextId("r");
    return new Promise((resolve, reject) => {
      this.#pending.set(requestId, { resolve, reject });
      ws.send(JSON.stringify({
        version: SIGNALING_VERSION, requestId, ...(creates ? { operationId: nextId("o") } : {}), callId: answer.call.id, endpointId: answer.endpoint,
        mediaEpoch: this.state.mediaEpoch, method, payload,
      }));
    });
  }

  #receive(text: string) {
    const message = JSON.parse(text) as SignalingReply | SignalingNotice;
    if ("requestId" in message) {
      const pending = this.#pending.get(message.requestId);
      this.#pending.delete(message.requestId);
      if (!pending) return;
      if (message.ok) pending.resolve(message.result);
      else pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      return;
    }
    void this.#notice(message).catch((error) => this.#options.log?.("A notice could not be handled.", error));
  }

  async #notice(notice: SignalingNotice) {
    switch (notice.notice) {
      case "participant.changed":
      case "call.changed":
      case "producer.paused":
      case "producer.resumed":
        this.#sync();
        if (notice.notice === "producer.paused" || notice.notice === "producer.resumed") {
          const id = notice.payload.producer as string;
          this.#set({ remote: this.state.remote.map((entry) => this.#consumers.get(id) && entry.track === this.#consumers.get(id)!.track ? { ...entry, paused: notice.notice === "producer.paused" } : entry) });
        }
        return;
      case "producer.added":
        this.#sync();
        if (this.#recv) await this.#consume(notice.payload.producer as ProducerView);
        return;
      case "producer.closed": {
        const id = notice.payload.producer as string;
        const mine = [...this.#producers.entries()].find(([, entry]) => entry.track === id);
        if (mine) {
          mine[1].producer.close();
          this.#producers.delete(mine[0]);
        }
        const consumer = this.#consumers.get(id);
        if (consumer) {
          consumer.close();
          this.#consumers.delete(id);
          this.#set({ remote: this.state.remote.filter((entry) => entry.track !== consumer.track) });
        }
        return;
      }
      case "stopped": {
        const what = notice.payload.stop as string[];
        this.#set({ stopped: { what, by: String(notice.payload.by ?? "") }, local: { ...this.state.local, audio: what.includes("audio") ? false : this.state.local.audio, video: what.includes("video") ? false : this.state.local.video, screen: what.includes("screen") ? false : this.state.local.screen } });
        return;
      }
      case "media.rebuild":
        // The media service lost the room: everything is set up again under the new epoch, through a new session on the
        // same endpoint, which answers the room's capabilities (RTC-020). The interruption shows as reconnecting. An
        // epoch this side has already set up is not set up twice.
        if ((notice.payload.mediaEpoch as number) <= this.state.mediaEpoch && this.state.media.state === "ready") return;
        this.#set({ mediaEpoch: notice.payload.mediaEpoch as number, media: { state: "connecting" } });
        this.#ws?.close();
        return;
      case "call.ended":
        this.#finish("ended", String(notice.payload.reason ?? ""));
        return;
      case "endpoint.closed": {
        const reason = String(notice.payload.reason ?? "");
        if (reason === "handover") {
          // Another device of the person's took the call over: this one keeps listening (RTC-013).
          for (const [, entry] of this.#producers) entry.producer.close();
          this.#producers.clear();
          this.#set({ local: { ...this.state.local, audio: false, video: false, screen: false }, reason: "handover" });
          return;
        }
        if (reason === "removed" || reason === "revoked") this.#finish("removed", reason);
        return;
      }
      default:
        return;
    }
  }

  #sync() {
    clearTimeout(this.#syncTimer);
    this.#syncTimer = setTimeout(() => {
      void this.#ask("session.sync").then((snapshot) => {
        this.#set({ snapshot: snapshot as CallSnapshot });
        // A track added while this side was setting up is received now: the snapshot is what holds.
        const producers = (snapshot as CallSnapshot).producers;
        if (this.#recv) for (const producer of producers) void this.#consume(producer);
        // And one closed while a notice was missed is let go.
        for (const [id, consumer] of this.#consumers) {
          if (producers.some((producer) => producer.id === id)) continue;
          consumer.close();
          this.#consumers.delete(id);
          this.#set({ remote: this.state.remote.filter((entry) => entry.track !== consumer.track) });
        }
      }).catch(() => undefined);
    }, 80);
  }

  async #setUpMedia(rtpCapabilities: unknown, producers: ProducerView[]) {
    this.#settingUp = (async () => {
      const { Device } = await import("mediasoup-client");
      const device = await Device.factory();
      await device.load({ routerRtpCapabilities: rtpCapabilities as never });
      this.#device = device;
      const iceServers = this.state.answer?.iceServers ?? [];
      const make = async (direction: "send" | "recv") => {
        const options = await this.#ask("transport.create", { direction }, true) as { id: string; iceParameters: never; iceCandidates: never; dtlsParameters: never };
        const transport = direction === "send"
          ? device.createSendTransport({ ...options, iceServers })
          : device.createRecvTransport({ ...options, iceServers });
        transport.on("connect", ({ dtlsParameters }, callback, errback) => {
          this.#ask("transport.connect", { transportId: transport.id, dtlsParameters }).then(() => callback(), errback);
        });
        transport.on("connectionstatechange", (state) => this.#transportState(transport, state));
        return transport;
      };
      if (this.state.snapshot?.you.actions.some((action) => action.startsWith("media.publish"))) {
        const send = await make("send");
        send.on("produce", ({ kind, rtpParameters, appData }, callback, errback) => {
          this.#ask("producer.create", { transportId: send.id, kind, rtpParameters, source: appData.source }, true)
            .then((made) => { const answer = made as { id: string; track: string }; (appData as { track?: string }).track = answer.track; callback({ id: answer.id }); }, errback);
        });
        this.#send = send;
      }
      this.#recv = await make("recv");
      this.#set({ media: { state: "ready" } });
      const stream = this.state.local.stream;
      if (this.state.local.audio && stream?.getAudioTracks()[0]) await this.#produce("microphone", stream.getAudioTracks()[0]).catch((error) => this.#options.log?.("The microphone was not published.", error));
      if (this.state.local.video && stream?.getVideoTracks()[0]) await this.#produce("camera", stream.getVideoTracks()[0]).catch((error) => this.#options.log?.("The camera was not published.", error));
      for (const producer of producers) await this.#consume(producer);
      this.#sync();
    })();
    try { await this.#settingUp; } catch (error) {
      this.#set({ media: { state: "unavailable", reason: error instanceof Error ? error.message : String(error) } });
    } finally { this.#settingUp = undefined; }
  }

  /** A transport whose ICE failed is restarted; one disconnected gets a moment to come back first (RTC-034). */
  #transportState(transport: Transport, state: string) {
    if (state === "connected") return this.state.connection !== "connected" && this.#set({ connection: "connected" });
    if (state !== "failed" && state !== "disconnected") return;
    this.#set({ connection: "reconnecting" });
    setTimeout(() => {
      if (transport.closed || transport.connectionState === "connected") return;
      void this.#ask("transport.restartIce", { transportId: transport.id })
        .then((answer) => transport.restartIce({ iceParameters: (answer as { iceParameters: never }).iceParameters }))
        .catch((error) => this.#options.log?.("ICE could not be restarted.", error));
    }, state === "failed" ? 0 : 2_000);
  }

  async #produce(source: TrackSource, track: MediaStreamTrack) {
    if (!this.#send) return;
    const producer = await this.#send.produce({
      track, appData: { source }, stopTracks: false,
      ...(source === "camera" ? { encodings: [{ maxBitrate: 900_000 }] } : {}),
    });
    this.#producers.set(source, { producer, track: (producer.appData as { track?: string }).track ?? "" });
    // The browser's own stop of a share, or a camera unplugged, closes the track and its producer (RTC-010, RTC-011).
    track.addEventListener("ended", () => { void this.#unpublish(source); });
  }

  async #unpublish(source: TrackSource) {
    const entry = this.#producers.get(source);
    if (!entry) return;
    this.#producers.delete(source);
    entry.producer.close();
    await this.#ask("producer.close", { track: entry.track }).catch(() => undefined);
    if (source === "screen") {
      this.state.local.screenStream?.getTracks().forEach((track) => track.stop());
      this.#set({ local: { ...this.state.local, screen: false, screenStream: undefined } });
    }
    if (source === "camera") this.#set({ local: { ...this.state.local, video: false } });
    if (source === "microphone") this.#set({ local: { ...this.state.local, audio: false } });
  }

  async #consume(producer: ProducerView) {
    if (!this.#recv || !this.#device || this.#consumers.has(producer.id) || this.#consuming.has(producer.id) || producer.endpoint === this.state.answer?.endpoint) return;
    this.#consuming.add(producer.id);
    try {
      const made = await this.#ask("consumer.create", { transportId: this.#recv.id, track: producer.id, rtpCapabilities: this.#device.rtpCapabilities }, true) as
        { id: string; track: string; kind: "audio" | "video"; rtpParameters: never; source: TrackSource; participant: string };
      const consumer = await this.#recv.consume({ id: made.id, producerId: made.track, kind: made.kind, rtpParameters: made.rtpParameters });
      this.#consumers.set(producer.id, consumer);
      // Resumed once this side is ready to receive, so the first frames are not lost (RTC-030).
      await this.#ask("consumer.resume", { consumerId: consumer.id });
      this.#set({ remote: [...this.state.remote, { participant: made.participant, source: made.source, track: consumer.track, paused: producer.paused }] });
    } catch (error) {
      this.#options.log?.("A track could not be received.", error);
    } finally {
      this.#consuming.delete(producer.id);
    }
  }

  #teardownMedia() {
    for (const consumer of this.#consumers.values()) consumer.close();
    this.#consumers.clear();
    this.#consuming.clear();
    for (const { producer } of this.#producers.values()) producer.close();
    this.#producers.clear();
    this.#send?.close();
    this.#recv?.close();
    this.#send = this.#recv = undefined;
    this.#device = undefined;
    this.#set({ remote: [] });
  }

  /** Turns the microphone on or off. Off pauses it here and at the server, so the others see it is off. */
  async setAudio(on: boolean, track?: MediaStreamTrack) {
    this.#set({ local: { ...this.state.local, audio: on }, ...(on ? { stopped: undefined } : {}) });
    // A microphone left off in the green room was disabled there: turning it on is enabling it again.
    for (const audio of [track, ...this.state.local.stream?.getAudioTracks() ?? []]) if (audio && on) audio.enabled = true;
    const entry = this.#producers.get("microphone");
    if (entry && !on) {
      entry.producer.pause();
      await this.#ask("producer.pause", { track: entry.track }).catch(() => undefined);
    } else if (entry && on) {
      entry.producer.resume();
      await this.#ask("producer.resume", { track: entry.track }).catch(async () => {
        // The host closed it: turning it on again is a new track, the person's own act, within the rules.
        this.#producers.delete("microphone");
        const audio = track ?? this.state.local.stream?.getAudioTracks()[0];
        if (audio) await this.#produce("microphone", audio).catch((error) => { this.#set({ local: { ...this.state.local, audio: false } }); throw error; });
      });
    } else if (on) {
      const audio = track ?? this.state.local.stream?.getAudioTracks()[0];
      if (audio && this.#send) await this.#produce("microphone", audio).catch((error) => { this.#set({ local: { ...this.state.local, audio: false } }); throw error; });
    }
  }

  /** Turns the camera on with this track, or off, which closes its producer and lets the camera's light go out. */
  async setVideo(on: boolean, track?: MediaStreamTrack) {
    if (!on) {
      this.#set({ local: { ...this.state.local, video: false } });
      await this.#unpublish("camera");
      return;
    }
    this.#set({ local: { ...this.state.local, video: true } });
    const video = track ?? this.state.local.stream?.getVideoTracks()[0];
    if (video && this.#send) await this.#produce("camera", video).catch((error) => { this.#set({ local: { ...this.state.local, video: false } }); throw error; });
  }

  /** A new device's track takes the place of the old one, on the same producer (RTC-010). */
  async replace(source: "microphone" | "camera", track: MediaStreamTrack, stream: MediaStream) {
    this.#set({ local: { ...this.state.local, stream } });
    const entry = this.#producers.get(source);
    if (entry) await entry.producer.replaceTrack({ track });
  }

  async share(stream: MediaStream | undefined) {
    if (!stream) return this.#unpublish("screen");
    const track = stream.getVideoTracks()[0];
    this.#set({ local: { ...this.state.local, screen: true, screenStream: stream } });
    await this.#produce("screen", track).catch(async (error) => {
      stream.getTracks().forEach((entry) => entry.stop());
      this.#set({ local: { ...this.state.local, screen: false, screenStream: undefined } });
      throw error;
    });
  }

  #finish(phase: "ended" | "removed", reason: string) {
    this.#closed = true;
    this.#teardownMedia();
    this.#options.keep?.set(undefined);
    this.#set({ phase, reason, connection: "closed" });
    this.#ws?.close();
  }

  /** Leaves on this device. The call goes on for the others. */
  async leave() {
    if (this.#closed) return;
    await this.#ask("endpoint.leave").catch(() => undefined);
    this.#finish("ended", "left");
  }

  dispose() {
    this.#closed = true;
    this.#teardownMedia();
    this.#ws?.close();
  }
}
