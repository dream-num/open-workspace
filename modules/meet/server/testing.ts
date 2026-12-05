import assert from "node:assert/strict";
import { test } from "node:test";
import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { ActionFollowupRecord, AttendeeAgentRecord, AttendeeNotesRecord, CallAnswerRecord, CallOpenQuestionRecord, MeetRepository, MeetingRecord, MessageRecord, MinutesPostRecord } from "./repository.ts";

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

  test(`${name}: grounded answers keep public and private entries apart, and open questions are kept in order (MA6)`, async () => {
    const store = await make();
    const pub: CallAnswerRecord = {
      id: "a1", workspace: "default", call: "c1", visibility: "public", channel: "voice", status: "answered",
      askedBy: "carol", askedByName: "Carol", agentId: "agent-ada", agentName: "Mochi · Ada's agent",
      question: "What is pricing?", answer: "Pricing is $10.", citations: [{ id: "cit1", kind: "file", title: "Plan", excerpt: "Pricing is $10", href: "#/file/f1" }],
      utteranceId: "u1", at: 100,
    };
    const priv: CallAnswerRecord = {
      id: "a2", workspace: "default", call: "c1", visibility: "private", recipient: "bob", channel: "private", status: "answered",
      askedBy: "bob", askedByName: "Bob", agentId: "agent-ada", agentName: "Mochi · Ada's agent",
      question: "Private question?", answer: "Private answer.", citations: [], at: 200,
    };
    await store.putCallAnswer(pub);
    await store.putCallAnswer(priv);
    assert.deepEqual(await store.callAnswers("default", "c1", { visibility: "public" }), [pub]);
    assert.deepEqual(await store.callAnswers("default", "c1", { visibility: "private", privateFor: "bob" }), [priv]);
    assert.deepEqual(await store.callAnswers("default", "c1", { visibility: "private", privateFor: "carol" }), []);
    assert.deepEqual(await store.callAnswer("default", "c1", "a1"), pub);
    const oq: CallOpenQuestionRecord = {
      id: "q1", workspace: "default", call: "c1", question: "What is Q5 budget?", askedBy: "bob", askedByName: "Bob", notedBy: "ada", notedByName: "Ada", at: 300,
    };
    await store.putOpenQuestion(oq);
    await store.setAnswerOpenQuestion("default", "c1", "a1", "q1");
    assert.equal((await store.callAnswer("default", "c1", "a1"))?.openQuestionId, "q1");
    assert.deepEqual(await store.openQuestions("default", "c1"), [oq]);
    assert.deepEqual(await store.openQuestions("other", "c1"), []);
  });

  test(`${name}: what is changed inside atomically is kept together, or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putMeeting(meeting("m1"));
      throw new Error("refused");
    }));
    assert.equal(await store.meeting("default", "m1"), undefined);
  });

  test(`${name}: agendas are kept per meeting and per call, and previous call agendas are recalled in recency order (MA5)`, async () => {
    const store = await make();
    await store.putMeeting(meeting("m1"));
    const planned: MeetingAgenda = {
      workspace: "default", meeting: "m1", goal: "Ship Q4", phase: "planned", autoAdvance: false,
      items: [{ id: "i1", title: "Status", minutes: 10, status: "upcoming", decisions: [], actions: [] }],
      parked: [], revision: 1, updatedAt: 100,
    };
    const call1: MeetingAgenda = {
      ...planned, call: "c1", phase: "closed", revision: 2, updatedAt: 200,
      parked: [{ id: "pk1", text: "Offsite dates", raisedBy: "bob", raisedByName: "Bob", at: 180 }],
    };
    const call2: MeetingAgenda = { ...planned, call: "c2", phase: "active", revision: 3, updatedAt: 300 };
    await store.putAgenda("meeting:m1", planned);
    await store.putAgenda("call:c1", call1);
    await store.putAgenda("call:c2", call2);
    assert.deepEqual(await store.agenda("default", "meeting:m1"), planned);
    assert.deepEqual(await store.agendaByCall("default", "c1"), call1);
    assert.equal(await store.agendaByCall("other", "c1"), undefined);
    assert.deepEqual(await store.previousCallAgenda("default", "m1", "c2"), call1);
    assert.deepEqual(await store.previousCallAgenda("default", "m1"), call2);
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

  test(`${name}: linked conversation, post-minutes settings, minutes posts and action follow-ups are persisted (MA9)`, async () => {
    const store = await make();
    const linked = meeting("m9", {
      conversation: { id: "space-1", thread: "root-1" },
      postMinutes: { reviewBeforePost: true, share: "editor" },
    });
    await store.putMeeting(linked);
    assert.deepEqual(await store.meeting("default", "m9"), linked);

    const post: MinutesPostRecord = {
      workspace: "default", summary: "sum-1", meeting: "m9", call: "c9",
      conversation: "space-1", thread: "root-1", host: "ada", state: "pending_review",
      share: "editor", reviewBeforePost: true, file: "file-1", summaryRevision: 1,
      preview: { title: "Weekly", decisions: ["Ship Friday"], actionItems: [{ text: "Write checklist", owner: "bob", acceptedInMeeting: true }] },
      createdAt: 100, updatedAt: 100,
    };
    await store.putMinutesPost(post);
    assert.deepEqual(await store.minutesPost("default", "sum-1"), post);
    assert.deepEqual(await store.minutesPosts("default", { meeting: "m9" }), [post]);
    assert.deepEqual(await store.minutesPosts("default", { call: "c9" }), [post]);
    assert.deepEqual(await store.minutesPosts("other", { meeting: "m9" }), []);

    const fu: ActionFollowupRecord = {
      id: "fu-1", workspace: "default", meeting: "m9", call: "c9", summary: "sum-1",
      todoId: "todo-1", host: "ada", owner: "bob", title: "Write checklist", dueDate: "2026-12-15",
      state: "following", followUntil: 9_000, createdAt: 100, updatedAt: 100,
    };
    await store.putActionFollowup(fu);
    assert.deepEqual(await store.actionFollowup("default", "fu-1"), fu);
    assert.deepEqual(await store.actionFollowupByTodo("default", "todo-1"), fu);
    assert.deepEqual(await store.actionFollowups("default", { meeting: "m9" }), [fu]);
    assert.deepEqual(await store.actionFollowups("default", { owner: "bob", state: "following" }), [fu]);
    assert.deepEqual(await store.actionFollowups("default", { owner: "carol" }), []);
  });

  test(`${name}: attending agent plans, host disallow flag and private attendee notes stay scoped to workspace and person (MA10)`, async () => {
    const store = await make();
    await store.putMeeting(meeting("m1", { allowAttendingAgents: false }));
    assert.equal((await store.meeting("default", "m1"))?.allowAttendingAgents, false);
    const plan: AttendeeAgentRecord = {
      workspace: "default", meeting: "m1", person: "grace", personName: "Grace", agentId: "agent-grace", agentName: "Pico",
      enabled: true, preparedUpdate: "QA passed.", call: "c1", delegation: "d1", updatedAt: 500,
    };
    await store.putAttendeeAgent(plan);
    assert.deepEqual(await store.attendeeAgent("default", "m1", "grace"), plan);
    assert.deepEqual(await store.attendeeAgents("default", "m1"), [plan]);
    assert.deepEqual(await store.attendeeAgentByCall("default", "c1", "grace"), plan);
    assert.equal(await store.attendeeAgent("other", "m1", "grace"), undefined);
    const notes: AttendeeNotesRecord = {
      id: "n1", workspace: "default", call: "c1", meeting: "m1", meetingTitle: "Weekly", person: "grace",
      agentId: "agent-grace", agentName: "Pico", preparedUpdate: "QA passed.", spokeUpdate: true, spokenText: "QA passed.",
      leftReason: "person_joined", items: [{ id: "i1", kind: "question", speaker: "Bob", text: "Is QA done?", at: 510 }],
      summary: "1 question for Grace.", createdAt: 500, updatedAt: 520, deliveredAt: 520,
    };
    await store.putAttendeeNotes(notes);
    assert.deepEqual(await store.attendeeNotes("default", "c1", "grace"), notes);
    assert.deepEqual(await store.attendeeNotesByMeeting("default", "m1", "grace"), notes);
    assert.deepEqual(await store.attendeeNotesOfPerson("default", "grace"), [notes]);
    assert.equal(await store.attendeeNotes("default", "c1", "ada"), undefined);
    assert.equal(await store.attendeeNotes("other", "c1", "grace"), undefined);
    await store.removeAttendeeAgent("default", "m1", "grace");
    assert.equal(await store.attendeeAgent("default", "m1", "grace"), undefined);
  });

  test(`${name}: auto-capture settings, external invites and user media preferences round-trip cleanly (BP27)`, async () => {
    const store = await make();
    const captured = meeting("m27", { autoCapture: { recording: true, transcript: true, notes: true, quality: "screen_hd" } });
    await store.putMeeting(captured);
    assert.deepEqual(await store.meeting("default", "m27"), captured);

    await store.putExternalInvite({ id: "ext-1", workspace: "default", meeting: "m27", email: "Partner@Example.org", name: "Partner Guest", invitedBy: "ada", invitedAt: 100 });
    const found = await store.externalInviteByEmail("default", "m27", "partner@example.org");
    assert.equal(found?.email, "partner@example.org");
    assert.equal((await store.externalInvites("default", "m27")).length, 1);
    assert.equal(await store.revokeExternalInvite("default", "m27", "partner@example.org", 200), true);
    assert.equal(await store.externalInviteByEmail("default", "m27", "partner@example.org"), undefined);

    await store.putUserPreferences({
      workspace: "default", user: "ada", noiseSuppression: true, studioSound: true,
      appearanceTouchUp: "subtle", lightingAdjustment: true, recordingQuality: "screen_hd", updatedAt: 300,
    });
    assert.deepEqual(await store.userPreferences("default", "ada"), {
      workspace: "default", user: "ada", noiseSuppression: true, studioSound: true,
      appearanceTouchUp: "subtle", lightingAdjustment: true, recordingQuality: "screen_hd", updatedAt: 300,
    });
    assert.equal(await store.userPreferences("other", "ada"), undefined);
  });
}
