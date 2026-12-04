import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createCallVoice, MAX_OGG_BUFFER_BYTES, MAX_OGG_PACKET_BYTES, oggOpusPackets, UTTERANCES_CHANNEL } from "./voice.ts";
import type { CallAgentRecord, CallRecord, ParticipantRecord, RtcRepository, VoiceSessionRecord, VoiceUtteranceRecord } from "./repository.ts";

function oggPage(segments: Uint8Array[]): Uint8Array {
  const headerLen = 27 + segments.length;
  const bodyLen = segments.reduce((sum, s) => sum + s.byteLength, 0);
  const out = new Uint8Array(headerLen + bodyLen);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[26] = segments.length;
  let offset = headerLen;
  for (let i = 0; i < segments.length; i++) {
    out[27 + i] = segments[i].byteLength;
    out.set(segments[i], offset);
    offset += segments[i].byteLength;
  }
  return out;
}

test("oggOpusPackets extracts valid Opus payloads and skips OpusHead/OpusTags", async () => {
  const head = oggPage([new TextEncoder().encode("OpusHead\x01\x01")]);
  const tags = oggPage([new TextEncoder().encode("OpusTags\x00\x00")]);
  const payload = new Uint8Array([0xf8, 0xff, 0xfe]);
  const audio = oggPage([payload]);

  async function* chunks() {
    yield head;
    yield tags;
    yield audio;
  }
  const got: Uint8Array[] = [];
  for await (const pkt of oggOpusPackets(chunks())) got.push(pkt);
  assert.equal(got.length, 1);
  assert.deepEqual([...got[0]], [...payload]);
});

test("oggOpusPackets fails closed when buffered Ogg bytes exceed MAX_OGG_BUFFER_BYTES", async () => {
  // Incomplete Ogg page declaring 255 segments of 255 bytes (65,025 bytes) repeated beyond buffer limit.
  const incompleteHeader = new Uint8Array(27 + 255);
  incompleteHeader.set([0x4f, 0x67, 0x67, 0x53], 0);
  incompleteHeader[26] = 255;
  incompleteHeader.fill(255, 27);

  async function* chunks() {
    yield incompleteHeader;
    // Feed chunks that keep buf growing past MAX_OGG_BUFFER_BYTES before page completes.
    yield new Uint8Array(MAX_OGG_BUFFER_BYTES);
  }
  await assert.rejects(async () => {
    for await (const _pkt of oggOpusPackets(chunks())) { /* drain */ }
  }, (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /page buffer limit/.test(err.message));
});

test("oggOpusPackets fails closed when an unterminated Ogg packet exceeds MAX_OGG_PACKET_BYTES", async () => {
  // Valid Ogg pages where every segment has length 255 (never terminating a packet).
  const fullSegment = new Uint8Array(255).fill(0xaa);
  const fullPage = oggPage(Array.from({ length: 200 }, () => fullSegment)); // 51,000 bytes per page

  async function* chunks() {
    const pagesNeeded = Math.ceil((MAX_OGG_PACKET_BYTES + 1) / (200 * 255)) + 1;
    for (let i = 0; i < pagesNeeded; i++) yield fullPage;
  }
  await assert.rejects(async () => {
    for await (const _pkt of oggOpusPackets(chunks())) { /* drain */ }
  }, (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /maximum packet size/.test(err.message));
});

test("split API and Worker voice instances share persisted floor grants and cancel notifications over repository and bus (B2)", async () => {
  const call: CallRecord = {
    id: "call-1", workspace: "w1", originType: "meet.meeting", originId: "m1", mode: "meeting", state: "active",
    createdBy: "ada", createdAt: 1, startedAt: 1, policy: defaultCallPolicy,
    policyRevision: 1, revision: 1, mediaEpoch: 1,
  };
  const hostAgent: CallAgentRecord = {
    workspace: "w1", call: "call-1", delegation: "del-host", participant: "p-host", endpoint: "ep-host",
    agent: "agent-ada", person: "ada", role: "host", state: "idle", held: false, joinedAt: 1, revision: 1,
  };
  const attendeeAgent: CallAgentRecord = {
    workspace: "w1", call: "call-1", delegation: "del-attendee", participant: "p-att", endpoint: "ep-att",
    agent: "agent-carol", person: "carol", role: "attendee", state: "idle", held: false, joinedAt: 2, revision: 1,
  };
  const participants = new Map<string, ParticipantRecord>([
    ["p-host", { id: "p-host", workspace: "w1", call: "call-1", user: "agent-ada", name: "Mochi", role: "cohost", admission: "admitted", source: "agent.delegation", reason: "host", stopped: { audio: false, video: false, screen: false }, revision: 1, kind: "agent" }],
    ["p-att", { id: "p-att", workspace: "w1", call: "call-1", user: "agent-carol", name: "Pico", role: "participant", admission: "admitted", source: "agent.delegation", reason: "attendee", stopped: { audio: false, video: false, screen: false }, revision: 1, kind: "agent" }],
  ]);
  let session: VoiceSessionRecord | undefined = { workspace: "w1", call: "call-1", state: "held", holder: "worker-1", fence: 1, updatedAt: 1 };
  const utterances = new Map<string, VoiceUtteranceRecord>();
  const repo = {
    call: async () => call,
    callAgents: async () => [hostAgent, attendeeAgent],
    callAgent: async (_w: string, _c: string, d: string) => d === "del-host" ? hostAgent : d === "del-attendee" ? attendeeAgent : undefined,
    participant: async (_w: string, id: string) => participants.get(id),
    voiceSession: async () => session ? { ...session } : undefined,
    putVoiceSession: async (next: VoiceSessionRecord) => { session = { ...next }; },
    putVoiceUtterance: async (row: VoiceUtteranceRecord) => { utterances.set(row.id, { ...row }); },
    voiceUtterance: async (_w: string, _c: string, id: string) => utterances.get(id),
    queuedVoiceUtterances: async () => [...utterances.values()].filter((u) => u.state === "queued"),
    atomically: async <T>(fn: (store: RtcRepository) => Promise<T>) => fn(repo as unknown as RtcRepository),
  } as unknown as RtcRepository;

  const listeners = new Map<string, Set<(raw: string) => void>>();
  const published: { channel: string; payload: Record<string, unknown> }[] = [];
  const bus = {
    async publish(channel: string, raw: string) {
      published.push({ channel, payload: JSON.parse(raw) as Record<string, unknown> });
      for (const fn of listeners.get(channel) ?? []) fn(raw);
      return true;
    },
    subscribe(channel: string, fn: (raw: string) => void) {
      let set = listeners.get(channel);
      if (!set) { set = new Set(); listeners.set(channel, set); }
      set.add(fn);
      return () => { set.delete(fn); };
    },
  };

  const makeVoice = () => createCallVoice({
    repository: repo,
    media: { configured: async () => true, onChange: () => () => {}, poke: () => {} } as never,
    exits: {} as never,
    configuration: { value: async () => undefined, secret: async () => undefined } as never,
    captions: { onCaption: () => () => {}, kept: async () => [] } as never,
    hearing: { needed: async () => false, admit: async () => {} } as never,
    bus,
    delegations: () => undefined,
    parts: () => ({}),
    callsAvailable: async () => ({ state: "ready" }),
    setState: async () => {},
    wake: async () => {},
    emitStage: () => {},
    log: () => {},
  });

  const apiVoice = makeVoice();
  const workerVoice = makeVoice();
  try {
    // 1. Default floor belongs to host on both processes.
    assert.equal((await apiVoice.floor("w1", "call-1"))?.delegation, "del-host");
    assert.equal((await workerVoice.floor("w1", "call-1"))?.delegation, "del-host");

    // 2. API grants floor to attending agent -> persisted in repository -> Worker reads the exact same grant.
    const granted = await apiVoice.grantFloor("w1", "call-1", "del-attendee", "ada");
    assert.equal(granted.delegation, "del-attendee");
    assert.equal(granted.role, "attending");
    const seenByWorker = await workerVoice.floor("w1", "call-1");
    assert.deepEqual(seenByWorker, { delegation: "del-attendee", participant: "p-att", role: "attending", grantedBy: "ada" });

    // 3. Worker accepts attending agent utterance because floor is persisted; finish row immediately to test handoff path.
    const handoffPromise = apiVoice.say("w1", "call-1", "del-attendee", {
      id: "utt-split-1", format: "opus",
      audio: (async function* () { yield new Uint8Array([1, 2, 3]); })(),
      text: "Split-process update",
    });
    // Wait briefly for apiVoice.say to queue the utterance in the shared repository.
    for (let i = 0; i < 40 && !utterances.has("utt-split-1"); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(utterances.get("utt-split-1")?.state, "queued");
    // Mark utterance done as Worker would after streaming it.
    utterances.set("utt-split-1", { ...utterances.get("utt-split-1")!, state: "done", playedMs: 250 });
    const spoken = await handoffPromise;
    assert.equal(spoken.playedMs, 250);

    // 4. API releases floor -> persisted floor cleared AND cancel notification published on UTTERANCES_CHANNEL for Worker.
    const afterRelease = await apiVoice.releaseFloor("w1", "call-1", "del-attendee");
    assert.equal(afterRelease?.delegation, "del-host");
    assert.equal((await workerVoice.floor("w1", "call-1"))?.delegation, "del-host");
    assert.ok(
      published.some((m) => m.channel === UTTERANCES_CHANNEL && m.payload.cancel === "del-attendee" && m.payload.reason === "stopped"),
      "releaseFloor publishes cross-process cancel notification on UTTERANCES_CHANNEL",
    );

    // 5. After release, Worker rejects attending agent speech with forbidden.
    await assert.rejects(
      () => workerVoice.say("w1", "call-1", "del-attendee", { id: "utt-split-2", format: "opus", audio: (async function* () {})() }),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
  } finally {
    apiVoice.close();
    workerVoice.close();
  }
});
