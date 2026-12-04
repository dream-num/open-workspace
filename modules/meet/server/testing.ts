import assert from "node:assert/strict";
import { test } from "node:test";
import type { MeetRepository, MeetingRecord, MessageRecord } from "./repository.ts";

/* What every store of Meet does, run against each (memory here, both databases in platform/database). */

const meeting = (id: string, change: Partial<MeetingRecord> = {}): MeetingRecord => ({
  id, workspace: "default", code: `abc-defg-${id.padStart(3, "x").slice(-3)}`, title: "Weekly", host: "ada", cohosts: ["hedy"], invitees: ["grace"], start: 1_000, end: 4_600,
  timeZone: "Europe/London", recurrence: "FREQ=WEEKLY;BYDAY=MO", languages: { caption: "en-US", transcription: "zh-CN" }, access: "trusted", guests: true, createdBy: "ada",
  createdAt: 100, revision: 2, ...change,
});
const message = (id: string, change: Partial<MessageRecord> = {}): MessageRecord => ({
  id, workspace: "default", meeting: "m1", call: "c1", author: "ada", authorName: "Ada", text: `Hello ${id}`, at: 100, ...change,
});

export function meetRepositoryContract(name: string, make: () => MeetRepository | Promise<MeetRepository>) {
  test(`${name}: meetings are kept as given, found by id within their organization and by code, and listed for the people in them`, async () => {
    const store = await make();
    const bare: MeetingRecord = { id: "m2", workspace: "default", code: "qrs-tuvw-xyz", host: "grace", cohosts: [], invitees: [], timeZone: "UTC", access: "open", guests: false, createdBy: "grace", createdAt: 200, revision: 1 };
    await store.putMeeting(meeting("m1"));
    await store.putMeeting(bare);
    assert.deepEqual(await store.meeting("default", "m1"), meeting("m1"));
    assert.deepEqual(await store.meeting("default", "m2"), bare);
    assert.equal(await store.meeting("other", "m1"), undefined);
    assert.equal((await store.meetingByCode("qrs-tuvw-xyz"))?.id, "m2");
    assert.equal(await store.meetingByCode("aaa-aaaa-aaa"), undefined);
    await assert.rejects(store.putMeeting({ ...bare, id: "m3" }), "a code is unique");
    await store.putMeeting({ ...meeting("m1"), title: "Renamed", invitees: [], revision: 3 });
    assert.equal((await store.meeting("default", "m1"))?.title, "Renamed");
    assert.deepEqual((await store.meetingsOf("default", "grace", 10)).map((entry) => entry.id), ["m2"]);
    assert.deepEqual((await store.meetingsOf("default", "hedy", 10)).map((entry) => entry.id), ["m1"]);
  });

  test(`${name}: the messages of a call are kept in order, the latest ones when there are many`, async () => {
    const store = await make();
    await store.putMeeting(meeting("m1"));
    await store.putMessage(message("a", { at: 300 }));
    await store.putMessage(message("b", { at: 100 }));
    await store.putMessage(message("c", { at: 200, call: "c2" }));
    assert.deepEqual((await store.messages("default", "c1", 10)).map((entry) => entry.id), ["b", "a"]);
    assert.deepEqual((await store.messages("default", "c1", 1)).map((entry) => entry.id), ["a"]);
    assert.deepEqual(await store.messages("other", "c1", 10), []);
    assert.deepEqual((await store.messages("default", "c2", 10))[0], message("c", { at: 200, call: "c2" }));
  });

  test(`${name}: what is changed inside atomically is kept together, or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putMeeting(meeting("m1"));
      throw new Error("refused");
    }));
    assert.equal(await store.meeting("default", "m1"), undefined);
  });

  test(`${name}: polls, anonymous ballots, Q&A queue, breakouts and call interaction settings round-trip cleanly`, async () => {
    const store = await make();
    await store.putPoll({
      id: "p1", workspace: "default", call: "c1", kind: "quiz", question: "2+2?",
      options: [{ id: "o1", text: "3" }, { id: "o2", text: "4" }],
      correctOptions: ["o2"], explanation: "Basic math",
      multipleChoice: false, anonymous: true, showResults: false, state: "open",
      createdBy: "ada", createdByName: "Ada", createdAt: 100,
    });
    assert.equal((await store.polls("default", "c1")).length, 1);
    assert.equal(await store.poll("other", "p1"), undefined);
    assert.equal(await store.recordPollVoter("default", "p1", "bob", 110), true);
    assert.equal(await store.recordPollVoter("default", "p1", "bob", 111), false);
    assert.deepEqual(await store.pollVoters("default", "p1"), ["bob"]);
    await store.putPollVote({ id: "v1", workspace: "default", poll: "p1", optionIds: ["o2"], isCorrect: true, votedAt: 110 });
    const votes = await store.pollVotes("default", "p1");
    assert.equal(votes.length, 1);
    assert.equal(votes[0].voterId, undefined);
    assert.equal(votes[0].isCorrect, true);

    await store.putQuestion({
      id: "q1", workspace: "default", call: "c1", authorId: "bob", authorName: "Bob",
      anonymous: false, text: "When is launch?", state: "open", createdAt: 200,
    });
    await store.setQuestionVote("default", "q1", "ada", true, 210);
    await store.setQuestionVote("default", "q1", "ada", true, 211);
    assert.deepEqual(await store.questionVotes("default", "c1"), [{ question: "q1", userId: "ada" }]);
    await store.setQuestionVote("default", "q1", "ada", false, 212);
    assert.deepEqual(await store.questionVotes("default", "c1"), []);

    await store.putBreakout({
      workspace: "default", call: "c1", state: "open",
      rooms: [{ id: "r1", name: "Room 1", breakoutCallId: "bc1", participants: ["bob"] }],
      broadcasts: [{ id: "b1", text: "2 mins left", by: "ada", byName: "Ada", at: 300 }],
      openedAt: 250, endsAt: 500, countdownSeconds: 30, updatedAt: 300,
    });
    assert.equal((await store.breakoutByRoom("default", "r1"))?.call, "c1");
    assert.equal((await store.expiredBreakouts(499)).length, 0);
    assert.equal((await store.expiredBreakouts(500)).length, 1);

    await store.putCallInteractionSettings({ workspace: "default", call: "c1", reactionsEnabled: false, updatedAt: 400 });
    assert.equal((await store.callInteractionSettings("default", "c1"))?.reactionsEnabled, false);
  });
}
