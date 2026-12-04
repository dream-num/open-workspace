import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import type { CallRecord, CaptionRecord, RtcRepository } from "@open-workspace/rtc-server/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresRtc } from "../postgres/rtc.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteRtc } from "../sqlite/rtc.ts";
import { startTestPostgres } from "./postgres.ts";
import { openTestDatabase } from "./sqlite.ts";

/*
 * A call's hearing as both databases keep it (MA2, migrations 332 and 333): who reads captions, which agents hear,
 * and the final captions while the call runs, each forgotten when the call ends.
 */

const call = (id: string, state: CallRecord["state"] = "active"): CallRecord => ({
  id, workspace: "default", originType: "meet.meeting", originId: "meeting", mode: "meeting", state,
  createdBy: "ada", createdAt: 100, policy: defaultCallPolicy, policyRevision: 1, revision: 1, mediaEpoch: 1,
});
const caption = (callId: string, position: number, extra: Partial<CaptionRecord> = {}): CaptionRecord => ({
  workspace: "default", call: callId, position, id: `c${position}`, participant: "p-ada", text: `Said ${position}.`, final: true, startAt: 1000 * position, ...extra,
});

for (const backend of ["sqlite", "postgres"] as const) {
  test(`${backend}: a call's captions, their readers and its listening agents are kept while it runs and forgotten when it ends`, async (t) => {
    const store: RtcRepository = await (async () => {
      if (backend === "sqlite") return sqliteRtc(openTestDatabase("ma2-hearing-"));
      const pg = await startTestPostgres();
      const db = await openPostgres(await pg.database(), workspaceMigrations);
      t.after(async () => { await db.close(); await pg.stop(); });
      return postgresRtc(db);
    })();
    await store.putCall(call("one"));
    await store.putCall(call("two"));

    // Who reads captions: one row per participant, turned on twice it stays as first turned on.
    await store.putCaptionReader({ workspace: "default", call: "one", participant: "p-bob", user: "bob", since: 10 });
    await store.putCaptionReader({ workspace: "default", call: "one", participant: "p-bob", user: "bob", since: 20 });
    await store.putCaptionReader({ workspace: "default", call: "one", participant: "p-cho", user: "cho", since: 15 });
    assert.deepEqual((await store.captionReaders("default", "one")).map((reader) => [reader.participant, reader.since]), [["p-bob", 10], ["p-cho", 15]]);
    assert.deepEqual(await store.captionReaders("other", "one"), [], "another organization's call of the same id is another call");
    await store.removeCaptionReader("default", "one", "p-cho");
    assert.deepEqual((await store.captionReaders("default", "one")).map((reader) => reader.participant), ["p-bob"]);

    // An agent that hears: one row per agent's participant, turned on again with notes it says so.
    const listening = { workspace: "default", call: "one", participant: "p-mochi", delegation: "d1", by: "ada", since: 30, notes: false };
    await store.putListening(listening);
    await store.putListening({ ...listening, notes: true, since: 31 });
    assert.deepEqual(await store.listening("default", "one"), [{ ...listening, notes: true, since: 31 }]);
    await store.removeListening("default", "one", "p-mochi");
    assert.deepEqual(await store.listening("default", "one"), []);
    await store.putListening(listening);

    // Final captions, by position; a position or an id taken twice in one call is refused.
    assert.equal(await store.lastCaptionPosition("default", "one"), 0);
    await store.atomically(async (tx) => {
      await tx.putCaption(caption("one", 1, { language: "en", endAt: 1500 }));
      await tx.putCaption(caption("one", 2, { byAgent: true }));
      await tx.putCaption(caption("one", 3));
    });
    await store.putCaption(caption("two", 1));
    await assert.rejects(store.putCaption(caption("one", 3, { id: "other" })));
    await assert.rejects(store.putCaption(caption("one", 4, { id: "c1" })));
    assert.equal(await store.lastCaptionPosition("default", "one"), 3);
    assert.deepEqual(await store.captions("default", "one", 0, 10), [caption("one", 1, { language: "en", endAt: 1500 }), caption("one", 2, { byAgent: true }), caption("one", 3)]);
    assert.deepEqual((await store.captions("default", "one", 1, 1)).map((each) => each.position), [2]);
    assert.deepEqual((await store.captions("default", "one", 0, 10, 2000)).map((each) => each.position), [2, 3], "nothing said before the reader's admission");
    assert.deepEqual(await store.caption("default", "one", "c2"), caption("one", 2, { byAgent: true }));
    assert.equal(await store.caption("default", "one", "nothing"), undefined);

    // Utterances handed to the holder (migration 334): queued, claimed (clearing audio), finished, forgotten when call ends.
    const u1 = {
      workspace: "default", call: "one", id: "u1", delegation: "d1", participant: "p-mochi", text: "Hello room.", language: "en",
      format: "opus" as const, audioBase64: "AQID", interrupt: false, state: "queued" as const, playedMs: 0, createdAt: 100, updatedAt: 100,
    };
    const u2 = {
      workspace: "default", call: "one", id: "u2", delegation: "d1", participant: "p-mochi",
      format: "pcm16" as const, sampleRate: 24000, interrupt: true, state: "queued" as const, playedMs: 0, createdAt: 200, updatedAt: 200,
    };
    await store.putVoiceUtterance(u1);
    await store.putVoiceUtterance(u2);
    assert.deepEqual((await store.queuedVoiceUtterances("default", "one")).map((entry) => entry.id), ["u1", "u2"]);
    const { audioBase64: _cleared, ...withoutAudio } = u1;
    await store.putVoiceUtterance({ ...withoutAudio, state: "interrupted", interrupted: "voice", playedMs: 320, updatedAt: 150 });
    const updated = await store.voiceUtterance("default", "one", "u1");
    assert.deepEqual(updated, { ...withoutAudio, state: "interrupted", interrupted: "voice", playedMs: 320, updatedAt: 150 });
    assert.equal("audioBase64" in updated!, false, "claimed audio bytes are cleared");
    assert.deepEqual((await store.queuedVoiceUtterances("default", "one")).map((entry) => entry.id), ["u2"]);

    // Per-listener translation preferences and deduplicated translation cache (MA11, migration 400).
    await store.putCaptionPreference({ workspace: "default", call: "one", participant: "p-bob", user: "bob", language: "zh-CN", interpretation: true, updatedAt: 40 });
    await store.putCaptionPreference({ workspace: "default", call: "one", participant: "p-cho", user: "cho", language: "fr", interpretation: false, updatedAt: 45 });
    assert.deepEqual(await store.captionPreference("default", "one", "p-bob"), { workspace: "default", call: "one", participant: "p-bob", user: "bob", language: "zh-CN", interpretation: true, updatedAt: 40 });
    assert.deepEqual((await store.captionPreferences("default", "one")).map((pref) => [pref.participant, pref.language, pref.interpretation]), [["p-bob", "zh-CN", true], ["p-cho", "fr", false]]);
    await store.putCaptionPreference({ workspace: "default", call: "one", participant: "p-bob", user: "bob", interpretation: false, updatedAt: 50 });
    assert.deepEqual(await store.captionPreference("default", "one", "p-bob"), { workspace: "default", call: "one", participant: "p-bob", user: "bob", interpretation: false, updatedAt: 50 });
    await store.putCaptionTranslation({ workspace: "default", call: "one", captionId: "c1", targetLanguage: "zh-CN", sourceLanguage: "en", text: "说 1。", createdAt: 60 });
    assert.deepEqual(await store.captionTranslation("default", "one", "c1", "zh-CN"), { workspace: "default", call: "one", captionId: "c1", targetLanguage: "zh-CN", sourceLanguage: "en", text: "说 1。", createdAt: 60 });
    assert.equal(await store.captionTranslation("default", "one", "c1", "fr"), undefined);

    // The call ends: the sweep finds it, and everything of its hearing goes; the other call keeps its own.
    assert.deepEqual(await store.heardCallsOver(10), []);
    await store.putCall(call("one", "ended"));
    assert.deepEqual(await store.heardCallsOver(10), [{ workspace: "default", call: "one" }]);
    await store.forgetHearing("default", "one");
    assert.deepEqual([await store.captions("default", "one", 0, 10), await store.captionReaders("default", "one"), await store.captionPreferences("default", "one"), await store.listening("default", "one"), await store.queuedVoiceUtterances("default", "one")], [[], [], [], [], []]);
    assert.equal(await store.captionTranslation("default", "one", "c1", "zh-CN"), undefined);
    assert.equal(await store.voiceUtterance("default", "one", "u1"), undefined);
    assert.deepEqual(await store.heardCallsOver(10), []);
    assert.equal((await store.captions("default", "two", 0, 10)).length, 1);
  });
}
