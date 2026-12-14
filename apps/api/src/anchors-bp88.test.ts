import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
  toWebAnnotationTarget,
  W3C_MEDIA_FRAGS_CONFORMS_TO,
} from "@open-workspace/core/anchors";
import {
  isPassageAnchor,
  isPassageAnchorQuote,
  QUOTE_CONTEXT_MAX_CHARS,
  type KnowledgePassage,
  type KnowledgeSearchInput,
  type KnowledgeSearchPage,
} from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";
import { configureSpeech, finishedRecording } from "./transcription.testing.ts";

/*
 * BP88 dual-DB integration tests (Z.17 E.8, E.9, E.10, Acceptance #5 Part 2):
 * Verifies `transcriptSegment`, `calendarEvent`, and `task` PassageSource producers across SQLite and PostgreSQL:
 * - Canonical `PassageAnchor` shape & `isPassageAnchor` validation;
 * - W3C Web Annotation target mapping (`toWebAnnotationTarget`, Media Fragments `t=start,end` for `transcriptSegment`,
 *   SpecificResource fragments for `calendarEvent` & `task`);
 * - Normalized <= 32 code-point prefix/suffix quote capture on `transcriptSegment` (independent of `minutes`);
 * - Strict current-rights ACL enforcement (including free-busy, private events, list sharing/revocation, and program grants).
 */

for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": BP88 emits valid transcriptSegment, calendarEvent, and task anchors with W3C Web Annotation mappings and strict ACLs", async t => {
    const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
    const stub = await startModelStub();
    t.after(() => stub.close());
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    let authorization!: Authorization;
    const fixture: ServerModule = {
      manifest: { id: "anchorfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AUTHORIZATION] },
      start(_host, services) { authorization = services.get(AUTHORIZATION); return {}; },
    };
    const api = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,rtc,meet,recording,transcription,models,calendar,todos,knowledge,anchorfixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });

    const admin = await api.person("manager", "owner", "default", 180_000);
    await api.database.accounts.addAdministrator("manager@example.com", Date.now());
    await api.database.accounts.claimAdministrator("manager@example.com", "manager");
    const ada = await api.person("ada", "member", "default", 180_000);
    const bob = await api.person("bob", "member", "default", 180_000);
    const carol = await api.person("carol", "member", "default", 180_000);

    const ok = async <T = Record<string, unknown>>(id: string, args: object, who: Headers = ada): Promise<T> => {
      const out = await api.capability(id, args, who);
      assert.equal(out.status, 200, `${id} failed (${out.status}): ${JSON.stringify(out.body)}`);
      return out.body as T;
    };
    const find = async (query: string, filters: Omit<KnowledgeSearchInput, "query"> = {}, who: Headers = ada) =>
      (await ok<KnowledgeSearchPage>("knowledge.search", { query, ranking: "keyword", ...filters }, who)).passages;
    const indexed = async (query: string, filters: Omit<KnowledgeSearchInput, "query">, who: Headers = ada) => {
      let hits: KnowledgePassage[] = [];
      await t.waitFor(async () => {
        hits = await find(query, filters, who);
        assert.ok(hits.length && hits.every(hit => !hit.id.startsWith("source.")), "Expected a current centrally indexed passage.");
      }, { timeout: 20_000 });
      return hits;
    };
    const deniedPassage = async (passageId: string, who: Headers) => {
      const out = await api.capability("knowledge.passage.get", { id: passageId }, who);
      assert.equal(out.status, 404, `expected 404 for unauthorized passage read, got ${out.status}: ${JSON.stringify(out.body)}`);
    };

    const knowledgeOnlyGrants = [
      kindGrant("knowledge.source", "search"),
      kindGrant("models.use", "spend"),
      kindGrant("knowledge.passage", "read"),
    ];
    const restrictedProgram = await api.app("Knowledge only without source grants", ada, {
      scope: "read",
      items: knowledgeOnlyGrants,
    });
    const fullProgram = await api.app("Full read program", ada, "read");

    // -------------------------------------------------------------------------
    // 1. `transcriptSegment` producer (independent of `minutes` module!)
    // -------------------------------------------------------------------------
    await configureSpeech((id, args) => api.capability(id, args, admin), stub);
    const prevSentence = "Before deciding, let us review the full multi-year Enterprise pricing baseline carefully.";
    const targetSentence = "We approve an eighty-five percent Solstice discount with annual prepayment.";
    const nextSentence = "Finance will confirm wire transfer settlement before provisioning seats.";
    const whisperSegment = (id: number, start: number, end: number, text: string) => ({
      id,
      seek: 0,
      start,
      end,
      text,
      tokens: [1],
      temperature: 0,
      avg_logprob: -0.2,
      compression_ratio: 1,
      no_speech_prob: 0,
    });
    const scriptedTranscript = {
      task: "transcribe",
      text: `${prevSentence} ${targetSentence} ${nextSentence}`,
      language: "en",
      duration: 0.12,
      segments: [
        whisperSegment(0, 0.01, 0.03, prevSentence),
        whisperSegment(1, 0.04, 0.08, targetSentence),
        whisperSegment(2, 0.09, 0.11, nextSentence),
      ],
    };
    const scriptRes = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "whisper-1", responses: [{ transcript: scriptedTranscript }] }),
    });
    assert.equal(scriptRes.ok, true);

    const callId = "call-bp88-" + engine;
    const { id: recordingId } = await finishedRecording(api.database, api.data, "ada", "default", {
      audio: readFileSync(new URL("../../../tests/support/silent-microphone.ogg", import.meta.url)),
      durationMs: 120,
      occurrence: { meeting: "meeting-bp88", call: callId },
    });
    const { transcript: transcriptId } = await ok<{ transcript: string }>("transcription.transcript.create", { recording: recordingId }, ada);
    let transcriptView!: { id: string; state: string; revision: number; segments: { segmentId: string; startMs: number; endMs: number; text: string }[] };
    await t.waitFor(async () => {
      transcriptView = await ok("transcription.transcript.get", { transcript: transcriptId }, ada);
      assert.equal(transcriptView.state, "ready");
    }, { timeout: 20_000 });

    const [transcriptHit] = await indexed("eighty-five percent Solstice discount", { module: "transcription" }, ada);
    assert.ok(transcriptHit, "expected transcriptSegment search hit");
    assert.equal(transcriptHit.resource.type, "transcription.transcript");
    assert.equal(transcriptHit.resource.id, transcriptId);
    assert.equal(isPassageAnchor(transcriptHit.anchor), true);
    assert.equal(transcriptHit.anchor.kind, "transcriptSegment");
    if (transcriptHit.anchor.kind === "transcriptSegment") {
      assert.equal(transcriptHit.anchor.callId, callId);
      assert.equal(transcriptHit.anchor.transcriptRevision, String(transcriptView.revision));
      assert.equal(transcriptHit.anchor.segmentId, "mic-1:1");
      assert.equal(transcriptHit.anchor.startMs, 1040);
      assert.equal(transcriptHit.anchor.endMs, 1080);
      assert.ok(transcriptHit.anchor.quote, "transcriptSegment must capture normalized quote");
      assert.equal(isPassageAnchorQuote(transcriptHit.anchor.quote), true);
      assert.equal(transcriptHit.anchor.quote.exact, targetSentence);
      assert.ok(transcriptHit.anchor.quote.prefix && [...transcriptHit.anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
      assert.ok(transcriptHit.anchor.quote.suffix && [...transcriptHit.anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);
      assert.equal(transcriptHit.anchor.quote.prefix, prevSentence.slice(-QUOTE_CONTEXT_MAX_CHARS));
      assert.equal(transcriptHit.anchor.quote.suffix, nextSentence.slice(0, QUOTE_CONTEXT_MAX_CHARS));
    }

    // Narrow date filters select the speech segment, even when the transcript starts before the requested window.
    const recording = await ok<{ timeline: { startedAt: number } }>("recording.recording.get", { recording: recordingId });
    const spokenAt = recording.timeline.startedAt + 1040;
    const spoken = await find("Solstice", { module: "transcription", from: spokenAt, to: spokenAt + 1 });
    assert.deepEqual(spoken.map(hit => hit.anchor), [transcriptHit.anchor]);
    assert.equal(spoken[0].updatedAt, spokenAt);
    assert.deepEqual(await find("Solstice", { type: "transcription.transcript", to: spokenAt }), []);

    // Verify W3C Web Annotation target mapping (W3C Media Fragments t=start,end + TextQuoteSelector).
    const transcriptWebTarget = toWebAnnotationTarget(
      `urn:open-workspace:transcription.transcript:${transcriptId}`,
      transcriptHit.anchor,
      transcriptHit.revision,
    );
    assert.equal(typeof transcriptWebTarget, "object");
    if (typeof transcriptWebTarget !== "string") {
      assert.equal(transcriptWebTarget.type, "SpecificResource");
      assert.equal(transcriptWebTarget.revision, String(transcriptView.revision));
      assert.ok(Array.isArray(transcriptWebTarget.selector));
      const mediaFrag = transcriptWebTarget.selector.find(s => s.type === "FragmentSelector");
      const quoteSel = transcriptWebTarget.selector.find(s => s.type === "TextQuoteSelector");
      assert.deepEqual(mediaFrag, {
        type: "FragmentSelector",
        value: "t=1.04,1.08",
        conformsTo: W3C_MEDIA_FRAGS_CONFORMS_TO,
      });
      assert.equal(quoteSel?.type, "TextQuoteSelector");
      assert.equal(quoteSel?.exact, targetSentence);
    }

    // Verify MCP parity & `knowledge.passage.get` exact match.
    const transcriptMcp = await api.mcp("tools/call", {
      name: "knowledge_search",
      arguments: { query: "eighty-five percent Solstice discount", module: "transcription", ranking: "keyword" },
    }, fullProgram.headers);
    assert.equal(transcriptMcp.body.result?.isError, undefined, JSON.stringify(transcriptMcp.body));
    const transcriptMcpPage = JSON.parse(transcriptMcp.body.result.content[0].text) as KnowledgeSearchPage;
    assert.equal(transcriptMcpPage.passages[0]?.anchor.kind, "transcriptSegment");
    assert.deepEqual(await ok<KnowledgePassage>("knowledge.passage.get", { id: transcriptHit.id }, ada), transcriptHit);

    // Strict current-rights ACL checks for `transcriptSegment`.
    assert.deepEqual(await find("eighty-five percent Solstice discount", { module: "transcription" }, bob), []);
    await deniedPassage(transcriptHit.id, bob);
    assert.deepEqual(await find("eighty-five percent Solstice discount", { module: "transcription" }, restrictedProgram.headers), []);
    await deniedPassage(transcriptHit.id, restrictedProgram.headers);

    // Grant bob viewer access to recording + transcript -> bob can read; revoke -> denied immediately.
    // Direct repository writes would skip search invalidation and the access event.
    const owner: ExecutionContext = { workspace: "default", actor: { kind: "person", id: "ada", name: "ada" },
      role: "member", scopes: ["read", "write"], channel: "http", requestId: "anchor-share" };
    const subject = { kind: "user", id: "bob" } as const;
    const transcript = { workspace: "default", type: "transcription.transcript", id: transcriptId };
    await ok("drive.access.grant", { id: recordingId, subject, role: "viewer" });
    await authorization.grant(owner, transcript, subject, "viewer");
    const [bobTranscriptHit] = await find("eighty-five percent Solstice discount", { module: "transcription" }, bob);
    assert.equal(bobTranscriptHit?.anchor.kind, "transcriptSegment");
    assert.deepEqual(await ok<KnowledgePassage>("knowledge.passage.get", { id: transcriptHit.id }, bob), bobTranscriptHit);

    // Revoke bob's access to the transcript -> immediate denial.
    await authorization.revoke(owner, transcript, subject);
    assert.deepEqual(await find("eighty-five percent Solstice discount", { module: "transcription" }, bob), []);
    await deniedPassage(transcriptHit.id, bob);

    // Editing another segment bumps transcriptRevision and refreshes prefix context.
    const editedPrev = "Updated résumé right before approval.";
    const editRes = await ok<{ transcript: string; revision: number }>("transcription.transcript.edit", {
      transcript: transcriptId,
      expectedRevision: transcriptView.revision,
      segmentId: "mic-1:0",
      text: editedPrev,
    }, ada);
    const [updatedHit] = await indexed("eighty-five percent Solstice discount", { module: "transcription" }, ada);
    assert.equal(updatedHit?.anchor.kind, "transcriptSegment");
    if (updatedHit.anchor.kind === "transcriptSegment") {
      assert.equal(updatedHit.anchor.transcriptRevision, String(editRes.revision));
      assert.equal(updatedHit.anchor.quote?.prefix, editedPrev.slice(-QUOTE_CONTEXT_MAX_CHARS));
    }
    const [folded] = await find("resume", { module: "transcription" });
    assert.equal(folded?.text, editedPrev, "The English search alias must preserve the original spelling in the citation.");

    // Protected-place exclusion: protecting the filed recording's Drive file immediately excludes its `transcriptSegment` passages.
    await ok("authorization.protection.set", {
      resource: { type: "drive.file", id: recordingId },
      reverifyHours: 1,
      approvers: "administrators",
    }, admin);
    assert.deepEqual(await find("eighty-five percent Solstice discount", { module: "transcription" }, ada), []);
    await deniedPassage(updatedHit.id, ada);

    // -------------------------------------------------------------------------
    // 2. `calendarEvent` producer, W3C SpecificResource mapping, and ACLs
    // -------------------------------------------------------------------------
    const adaCalendarId = (await ok<{ id: string }[]>("calendar.calendar.list", {}, ada))[0].id;
    const when = { kind: "instant", start: "2031-05-01T09:00:00.000Z", end: "2031-05-01T09:30:00.000Z" };
    const series = await ok<{ id: string; version: number }>("calendar.event.create", {
      calendar: adaCalendarId,
      title: "Zephyr Quarterly Board Review",
      location: "Cedar Boardroom",
      description: "Finalize Q4 discount guidelines.",
      time: when,
      recurrence: "FREQ=WEEKLY;COUNT=3",
    }, ada);
    const invitedOccurrence = "2031-05-15T09:00:00.000Z";
    await ok("calendar.event.update", {
      event: series.id,
      expectedVersion: series.version,
      scope: "this",
      recurrenceId: invitedOccurrence,
      attendees: ["bob"],
    }, ada);

    const [bobEventHit] = await find("Zephyr Quarterly", { module: "calendar", person: "bob" }, bob);
    assert.ok(bobEventHit, "expected calendarEvent search hit for invited occurrence");
    assert.equal(bobEventHit.resource.type, "calendar.event");
    assert.equal(bobEventHit.resource.id, series.id);
    assert.equal(isPassageAnchor(bobEventHit.anchor), true);
    assert.equal(bobEventHit.anchor.kind, "calendarEvent");
    if (bobEventHit.anchor.kind === "calendarEvent") {
      assert.equal(bobEventHit.anchor.calendarId, adaCalendarId);
      assert.equal(bobEventHit.anchor.eventId, series.id);
      assert.equal(bobEventHit.anchor.occurrence, invitedOccurrence);
    }

    const calendarWebTarget = toWebAnnotationTarget(
      `urn:open-workspace:calendar.event:${series.id}`,
      bobEventHit.anchor,
      bobEventHit.revision,
    );
    assert.equal(typeof calendarWebTarget, "object");
    if (typeof calendarWebTarget !== "string") {
      assert.equal(calendarWebTarget.type, "SpecificResource");
      assert.deepEqual(calendarWebTarget.selector, {
        type: "FragmentSelector",
        value: `calendarEvent=${encodeURIComponent(adaCalendarId)}/${encodeURIComponent(series.id)}/${encodeURIComponent(invitedOccurrence)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
    }
    assert.deepEqual(await ok<KnowledgePassage>("knowledge.passage.get", { id: bobEventHit.id }, bob), bobEventHit);

    // Bob’s person filter reads live occurrences. The unfiltered MCP query needs the indexed series.
    const [seriesHit] = await indexed("Zephyr Quarterly", { module: "calendar" }, ada);
    assert.equal(seriesHit.resource.id, series.id);
    const calMcp = await api.mcp("tools/call", {
      name: "knowledge_search",
      arguments: { query: "Zephyr Quarterly", module: "calendar", ranking: "keyword" },
    }, fullProgram.headers);
    assert.equal(calMcp.body.result?.isError, undefined, JSON.stringify(calMcp.body));
    const calMcpPage = JSON.parse(calMcp.body.result.content[0].text) as KnowledgeSearchPage;
    assert.equal(calMcpPage.passages[0]?.anchor.kind, "calendarEvent");

    // Strict ACL, freeBusy, and private-event checks for `calendarEvent`.
    assert.deepEqual(await find("Zephyr Quarterly", { module: "calendar" }, carol), []);
    await deniedPassage(bobEventHit.id, carol);
    assert.deepEqual(await find("Zephyr Quarterly", { module: "calendar" }, restrictedProgram.headers), []);
    await deniedPassage(bobEventHit.id, restrictedProgram.headers);

    const privateEvent = await ok<{ id: string }>("calendar.event.create", {
      calendar: adaCalendarId,
      title: "Private Obsidian Acquisition",
      time: when,
      visibility: "private",
    }, ada);
    const [adaPrivateHit] = await indexed("Obsidian Acquisition", { module: "calendar" }, ada);
    assert.equal(adaPrivateHit?.resource.id, privateEvent.id);
    assert.equal(adaPrivateHit?.anchor.kind, "calendarEvent");

    // freeBusy share hides ALL details (both normal and private events).
    await ok("calendar.access.share", { calendar: adaCalendarId, subject: { kind: "user", id: "carol" }, level: "freeBusy" }, ada);
    assert.deepEqual(await find("Zephyr Quarterly", { module: "calendar" }, carol), []);
    assert.deepEqual(await find("Obsidian Acquisition", { module: "calendar" }, carol), []);
    await deniedPassage(bobEventHit.id, carol);
    await deniedPassage(adaPrivateHit.id, carol);

    // read share exposes normal events, but STILL strictly hides private events.
    await ok("calendar.access.share", { calendar: adaCalendarId, subject: { kind: "user", id: "carol" }, level: "read" }, ada);
    const [carolNormalHit] = await indexed("Zephyr Quarterly", { module: "calendar" }, carol);
    assert.equal(carolNormalHit?.anchor.kind, "calendarEvent");
    assert.deepEqual(await find("Obsidian Acquisition", { module: "calendar" }, carol), []);
    await deniedPassage(adaPrivateHit.id, carol);

    // Uninviting bob revokes bob's access immediately.
    const latestSeries = await ok<{ version: number }>("calendar.event.get", { event: series.id }, ada);
    await ok("calendar.event.update", {
      event: series.id,
      expectedVersion: latestSeries.version,
      scope: "this",
      recurrenceId: invitedOccurrence,
      attendees: [],
    }, ada);
    assert.deepEqual(await find("Zephyr Quarterly", { module: "calendar" }, bob), []);
    await deniedPassage(bobEventHit.id, bob);

    // -------------------------------------------------------------------------
    // 3. `task` producer, W3C SpecificResource mapping, and list/task ACLs
    // -------------------------------------------------------------------------
    const financeList = await ok<{ id: string }>("todos.list.create", { title: "Q4 Finance Closing" }, ada);
    const createdTask = await ok<{ id: string; list: string; version: number }>("todos.item.create", {
      list: financeList.id,
      title: "Verify Solstice annual prepayment wire",
      notes: "Confirm settled funds before provisioning.",
    }, ada);

    const [taskHit] = await indexed("annual prepayment wire", { module: "todos", person: "ada" }, ada);
    assert.ok(taskHit, "expected task search hit");
    assert.equal(taskHit.resource.type, "todos.item");
    assert.equal(taskHit.resource.id, createdTask.id);
    assert.equal(isPassageAnchor(taskHit.anchor), true);
    assert.equal(taskHit.anchor.kind, "task");
    if (taskHit.anchor.kind === "task") {
      assert.equal(taskHit.anchor.listId, financeList.id);
      assert.equal(taskHit.anchor.taskId, createdTask.id);
    }

    const taskWebTarget = toWebAnnotationTarget(
      `urn:open-workspace:todos.item:${createdTask.id}`,
      taskHit.anchor,
      taskHit.revision,
    );
    assert.equal(typeof taskWebTarget, "object");
    if (typeof taskWebTarget !== "string") {
      assert.equal(taskWebTarget.type, "SpecificResource");
      assert.deepEqual(taskWebTarget.selector, {
        type: "FragmentSelector",
        value: `task=${encodeURIComponent(financeList.id)}/${encodeURIComponent(createdTask.id)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
    }
    assert.deepEqual(await ok<KnowledgePassage>("knowledge.passage.get", { id: taskHit.id }, ada), taskHit);

    // MCP check for task
    const taskMcp = await api.mcp("tools/call", {
      name: "knowledge_search",
      arguments: { query: "annual prepayment wire", module: "todos", ranking: "keyword" },
    }, fullProgram.headers);
    assert.equal(taskMcp.body.result?.isError, undefined, JSON.stringify(taskMcp.body));
    const taskMcpPage = JSON.parse(taskMcp.body.result.content[0].text) as KnowledgeSearchPage;
    assert.equal(taskMcpPage.passages[0]?.anchor.kind, "task");

    // Strict list/task ACL checks for `task`.
    assert.deepEqual(await find("annual prepayment wire", { module: "todos" }, bob), []);
    await deniedPassage(taskHit.id, bob);
    assert.deepEqual(await find("annual prepayment wire", { module: "todos" }, restrictedProgram.headers), []);
    await deniedPassage(taskHit.id, restrictedProgram.headers);

    // Share list with bob -> bob sees task anchor; unshare -> immediately denied.
    await ok("todos.list.share", { list: financeList.id, subject: { kind: "user", id: "bob" }, level: "read" }, ada);
    const [bobTaskHit] = await indexed("annual prepayment wire", { module: "todos" }, bob);
    assert.equal(bobTaskHit?.anchor.kind, "task");
    if (bobTaskHit.anchor.kind === "task") {
      assert.equal(bobTaskHit.anchor.listId, financeList.id);
      assert.equal(bobTaskHit.anchor.taskId, createdTask.id);
    }
    assert.deepEqual(await ok<KnowledgePassage>("knowledge.passage.get", { id: taskHit.id }, bob), bobTaskHit);

    await ok("todos.list.unshare", { list: financeList.id, subject: { kind: "user", id: "bob" } }, ada);
    assert.deepEqual(await find("annual prepayment wire", { module: "todos" }, bob), []);
    await deniedPassage(taskHit.id, bob);

    // Dismissed-task exclusion: a proposed pending task is searchable until dismissed, after which search and passage.get exclude it.
    const proposedTask = await ok<{ id: string; state: string }>("todos.item.create", {
      list: financeList.id,
      title: "Dismissed Solstice follow-up check",
      proposed: true,
    }, ada);
    assert.equal(proposedTask.state, "pending");
    // BM25 can also match the other task on "Solstice". Use the one term unique to this proposal.
    const [pendingTaskHit] = await indexed("Dismissed", { module: "todos" }, ada);
    assert.ok(pendingTaskHit, "expected pending task anchor before dismissal");
    assert.equal(pendingTaskHit.anchor.kind, "task");
    if (pendingTaskHit.anchor.kind === "task") {
      assert.equal(pendingTaskHit.anchor.listId, financeList.id);
      assert.equal(pendingTaskHit.anchor.taskId, proposedTask.id);
    }
    const dismissedTask = await ok<{ id: string; state: string }>("todos.item.dismiss", { item: proposedTask.id }, ada);
    assert.equal(dismissedTask.state, "dismissed");
    assert.deepEqual(await find("Dismissed", { module: "todos" }, ada), []);
    await deniedPassage(pendingTaskHit.id, ada);
  });
}
