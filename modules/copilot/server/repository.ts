import type { ResourceRef } from "@open-workspace/core/resource";
import type { PlainDate } from "@open-workspace/core/localization";
import type { PlaceMemoryCategory, PlaceMemoryEntry, PlaceMemoryKind } from "@open-workspace/core/place-memory";
import type {
  CodeConnectorConfig,
  CopilotGemView,
  CrmConnectorConfig,
  DailyBriefingView,
  ResearchReportView,
  WorkspaceConnectorKind,
  WorkspaceConnectorScope,
} from "@open-workspace/core/workspace-connectors";
import type {
  ActivityView, AgentCallInvitation, AgentCallingSettings, AgentFace, AgentPersona, FailureView, RunState, RunStep, RunTarget, RunTime, RunView, WorkSource,
} from "@open-workspace/copilot-contracts";
import type { AgentSkillRole, SkillScope, SkillState, SkillText, UsedSkill } from "@open-workspace/core/skills";
import { token } from "@open-workspace/server-core/module";
import type { SelectedRunSources } from "./selected-sources.ts";

/*
 * Where Copilot keeps its conversations and their runs (COP-12): a session per conversation, a run per turn with its
 * state, its target and the revision it read, the profile version it used, the calls it made and references to what it
 * produced. Not the documents it read and not what was sent to the model: the prompt and the answer are kept as the
 * conversation, under the organization's retention.
 */

export interface StoredSession { id: string; workspace: string; user: string; title: string; createdAt: number; updatedAt: number }

export interface StoredRun {
  id: string;
  session: string;
  workspace: string;
  user: string;
  state: RunState;
  prompt: string;
  /** `voice` when the person said the prompt (VOI-020); a typed prompt has none. */
  input?: "voice";
  voiceBlob?: string;
  answer: string;
  target?: RunTarget;
  /** Task-only source receipts share the stored context JSON with ordinary runs' editor context. Absence means unknown. */
  context?: RunView["context"] | { mentionRead: ResourceRef[] } | SelectedRunSources;
  profileVersion: string;
  provider: string;
  use: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
  /** An active tool wait keeps only its request ID alongside the step in its stored JSON. */
  steps: (RunStep & { pendingRequest?: string })[];
  /** What the run made: the files a call answered with. */
  artifacts: ResourceRef[];
  /** The skills it was given (WA6). */
  skills?: UsedSkill[];
  /** The time it reads its prompt in and the expressions it found (G8, migration 206). */
  time?: RunTime;
}

/*
 * The skills a person writes (WA6, migration 192). A person's skill is a Drive file, whose text Drive keeps; Copilot
 * keeps who owns it and where it came from. An organization's skill is published by its administrators and kept here
 * whole. Who turned which skill on is a state per person.
 */
export interface StoredSkill {
  workspace: string;
  id: string;
  scope: SkillScope;
  /** A person's skill: its owner. The organization's: who published it. */
  owner: { id: string; name: string };
  createdAt: number;
  updatedAt: number;
  /** The workspace's template it was made from, or the skill it was copied from. */
  template?: string;
  copiedFrom?: string;
  /** The organization's skill: its text, and the person's skill it was published from. */
  text?: SkillText;
  publishedFrom?: string;
  /** When set, this skill is for hosting meetings (`host`) or managing Chat spaces (`spaceAgent`) (AGH-021). */
  role?: AgentSkillRole;
  /** True when this organization skill is the default replacing the shipped skill for `role`. */
  roleDefault?: boolean;
}

/** A stored workspace context connector (BP29; migration 500). Secrets are kept only as sealed references. */
export interface StoredConnector {
  id: string;
  workspace: string;
  kind: WorkspaceConnectorKind;
  scope: WorkspaceConnectorScope;
  ownerId: string;
  name: string;
  description?: string;
  enabled: boolean;
  secretRef?: string;
  crm?: CrmConnectorConfig;
  code?: CodeConnectorConfig;
  codeFiles?: { path: string; content: string; size: number }[];
  createdAt: number;
  updatedAt: number;
  version: number;
}

/** A stored reusable specialist assistant (Gem) (BP29; migration 500). */
export type StoredGem = CopilotGemView;

/** A stored multi-step research report (BP29; migration 500). */
export type StoredResearchReport = ResearchReportView;

/** A stored daily spoken briefing (BP29; migration 500). */
export type StoredDailyBriefing = DailyBriefingView;

/** A person's choice for one skill. */
export interface StoredSkillState { workspace: string; person: string; skill: string; state: SkillState; at: number }

/**
 * A person's Workspace Agent as Copilot keeps it (WA1): its name, persona and face. `id` is its account's, which the
 * accounts module gives where there are accounts; the person is the key, one agent each in an organization.
 */
export interface StoredAgent {
  workspace: string;
  person: string;
  id: string;
  name: string;
  persona: AgentPersona;
  face: AgentFace;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/** A note of the agent's memory (WSA-004), its person's data. */
export interface StoredNote { workspace: string; person: string; id: string; text: string; createdAt: number; updatedAt: number }

/**
 * A note kept for a shared place (AX3; AGH-015, AGH-016): a meeting series (`meet.meeting`) or a Chat space
 * (`chat.conversation`). Kept in its own table (`copilot_place_memories`), strictly separate from `StoredNote`.
 */
export interface StoredPlaceMemory extends PlaceMemoryEntry {
  workspace: string;
}

/*
 * The agent at work on its own (WA2, migration 184): its work state, what changed for it since it last looked, its
 * activity and its failures, each its person's. Its proposals are requests of the request service (AP3, migration 260). Kept as JSON beside the columns that are searched.
 */

/** An agent's work: whether its person stopped it, when it looks next, and today's spending (WSA-015). */
export interface DueTodo { item: string; date: PlainDate }

export interface StoredNotice {
  id: string; at: number; kind: "proposal" | "work"; request?: string; calendarEvent?: string; scheduled?: boolean; sourceRun?: string;
  minutes?: { summary: string; recording: string };
  meetingRecap?: { summary: string; call: string; meeting?: string; title?: string; file?: string };
  preparation?: { event: string; recurrenceId: string; start: string };
  due?: DueTodo;
  report?: string;
  /** Native Chat notification ids only. Zero dismisses this delivery, a future timestamp snoozes it. */
  highlight?: { notifications: string[]; hiddenUntil?: number; outputs?: Partial<Record<string, { revision: string; id: string }>> };
  followup?: import("./mail-followups.ts").Followup;
  attendeeNotes?: { id: string; call: string; meeting?: string; meetingTitle?: string; agentName: string; summary: string; spokeUpdate: boolean; itemCount: number };
}

export interface StoredWork {
  dailyReport?: import("@open-workspace/copilot-contracts").DailyReportView;
  chatHighlights?: { since: Partial<Record<import("@open-workspace/copilot-contracts").HighlightSource, number>>; minutes: number; version: number };
  calling?: AgentCallingSettings;
  invitation?: AgentCallInvitation;
  conversationClearedAt?: number;
  /** A bounded claim before forwarding a recorded message to a paid speech model. */
  voiceClaim?: { token: string; expires: number };
  workspace: string;
  person: string;
  /** When its person stopped it; a stop holds until they resume it (WSA-032). */
  stoppedAt?: number;
  stoppedBy?: string;
  /** When it was resumed last: a scheduled wake planned before then is not the current plan. */
  resumedAt?: number;
  nextWake?: number;
  /** Fixed origin for calendar intervals; individual event wakes never move it. */
  wakeSchedule?: { rule: string; anchor: number };
  lastWake?: number;
  /** The first-hour proposal already published for this agent, even after its queue task is removed. */
  firstHourRequest?: string;
  /** The day its spending counts on, in its person's zone, and the model calls made that day. */
  day: string;
  calls: number;
  /** Work its person did that may repeat, by a key of what and where, each with the times seen (WA4, WSA-029). */
  repeats?: RepeatedWork[];
  version: number;
}

/** One piece of work its person did more than once: where, when in their week, and whether a flow was proposed for it. */
export interface RepeatedWork {
  key: string;
  /** The event it was seen by. */
  type: string;
  /** Each time, newest last: the instant, the local date and weekday (1 is Monday) and the minute of the day in the person's zone. */
  seen: { at: number; date: string; weekDay: number; minute: number }[];
  timeZone: string;
  proposedAt?: number;
}

/** Something that changed for the person since the agent last looked: an event, or a task its person handed it. */
export interface StoredInboxItem {
  recording?: string;
  /** This change came from a plugin declaration. Reopen its subject before the next triage. */
  declaredSource?: true;
  workspace: string;
  person: string;
  /** The event's id, or the task's: an item is kept once. */
  id: string;
  at: number;
  source: WorkSource;
  /** For a task, what the person asked; for an event, what it says, as data. */
  text: string;
}

export type StoredActivity = ActivityView & {
  workspace: string;
  person: string;
  /** The request id of the call it is about, when it is about one the pipeline took: what ties it to the audit's record. */
  request?: string;
  /** The chain that call was made in, when it is not a run's: a proposal's and the act its approval ran. */
  chain?: string;
  /** When its person undid it in My agents, and who: what it made is then no longer listed as made. */
  undoneAt?: number;
  undoneBy?: string;
};
/** A failure, under the key that makes the same failure one entry: `model`, `routine:<id>`, `budget`. */
export type StoredFailure = FailureView & { workspace: string; person: string; key: string; resolvedAt?: number };

export interface CopilotRepository {
  /** A private thread's deliveries are unique by source and disappear with its session. */
  addNotice(workspace: string, session: string, notice: StoredNotice): Promise<boolean>;
  /** Keeps a changed private delivery only if the employee or another worker hasn't changed it since it was read. */
  changeNotice(workspace: string, session: string, previous: StoredNotice, entry: StoredNotice): Promise<boolean>;
  notices(workspace: string, session: string, limit: number): Promise<StoredNotice[]>;
  notice(workspace: string, session: string, id: string): Promise<StoredNotice | undefined>;
  putSession(session: StoredSession): Promise<void>;
  session(workspace: string, id: string): Promise<StoredSession | undefined>;
  /** A person's conversations in an organization, the latest first. */
  sessions(workspace: string, user: string, limit: number): Promise<StoredSession[]>;
  /** Removes a conversation with its runs. */
  removeSession(workspace: string, id: string, user: string): Promise<boolean>;
  putRun(run: StoredRun): Promise<void>;
  run(workspace: string, id: string): Promise<StoredRun | undefined>;
  /** A conversation's runs, the first first. */
  runs(workspace: string, session: string, user: string): Promise<StoredRun[]>;
  /** Runs recorded as running or waiting in any organization, including runs live in another process. */
  unfinished(): Promise<StoredRun[]>;
  /** Removes an organization's conversations not touched since `before`, with their runs. Answers how many. */
  purge(workspace: string, before: number): Promise<number>;
  /** The person's agent in the organization. */
  agent(workspace: string, person: string): Promise<StoredAgent | undefined>;
  /** The organization's agents, for its administrators, the first made first. */
  agents(workspace: string): Promise<StoredAgent[]>;
  /**
   * Keeps an agent, as its version `expectedVersion` was read: 0 makes it, and is refused when the person has one.
   * Answers false when it was changed or made in between, and nothing is kept.
   */
  putAgent(agent: StoredAgent, expectedVersion: number): Promise<boolean>;
  /** The agent's notes, the latest change first. */
  notes(workspace: string, person: string): Promise<StoredNote[]>;
  /** Adds a note or corrects one of the person's: another person's note is never touched. Answers whether it was kept. */
  putNote(note: StoredNote): Promise<boolean>;
  /** Removes one of the person's notes, or all of them without an id. Answers how many. */
  removeNotes(workspace: string, person: string, id?: string): Promise<number>;
  /** Notes kept for one shared place (AX3), newest change first. Strictly separate from personal `notes`. */
  placeMemories(workspace: string, placeKind: PlaceMemoryKind, placeId: string, options?: { category?: PlaceMemoryCategory; includeArchived?: boolean; now?: number }): Promise<StoredPlaceMemory[]>;
  /** One note of a shared place by id, or undefined. */
  placeMemory(workspace: string, placeKind: PlaceMemoryKind, placeId: string, id: string): Promise<StoredPlaceMemory | undefined>;
  /**
   * Adds or updates a note in one shared place. When `expectedVersion` is omitted or 0, inserts a new row (refusing
   * duplicates); when positive, updates only if the existing row matches `expectedVersion`.
   */
  putPlaceMemory(entry: StoredPlaceMemory, expectedVersion?: number): Promise<boolean>;
  /** Permanently removes one note of a shared place. Answers whether it existed. */
  removePlaceMemory(workspace: string, placeKind: PlaceMemoryKind, placeId: string, id: string): Promise<boolean>;
  /** Permanently clears all notes of a shared place, or only those of `category`. Answers how many were removed. */
  clearPlaceMemories(workspace: string, placeKind: PlaceMemoryKind, placeId: string, category?: PlaceMemoryCategory): Promise<number>;
  /**
   * Purges expired or retained-out notes for a place kind (CHAT-071): when `before` is given, deletes entries with
   * `updatedAt < before` or expired at `now`; when `before` is omitted and `placeId` is given, deletes all entries of that place.
   */
  purgePlaceMemories(workspace: string, placeKind: PlaceMemoryKind, options?: { placeId?: string; before?: number; now?: number }): Promise<number>;
  /** The agent's work state, when it has worked or been planned. */
  work(workspace: string, person: string): Promise<StoredWork | undefined>;
  /** Keeps it, as its version `expectedVersion` was read: 0 makes it. Answers false when it changed in between. */
  putWork(work: StoredWork, expectedVersion: number): Promise<boolean>;
  /**
   * The agents, in every organization, that have no wake planned at or after `before`: never planned, or a planned
   * wake that nobody ran. Each by its organization and person, the first made first.
   */
  unplanned(before: number, limit: number): Promise<{ workspace: string; person: string }[]>;
  /** Adds an item once: answers false when it was there. */
  addInbox(item: StoredInboxItem): Promise<boolean>;
  /** What waits for the agent, the oldest first. */
  inbox(workspace: string, person: string, limit: number): Promise<StoredInboxItem[]>;
  /** Removes what a wake has taken. Answers how many. */
  takeInbox(workspace: string, person: string, ids: string[]): Promise<number>;
  addActivity(entry: StoredActivity): Promise<void>;
  activity(workspace: string, id: string): Promise<StoredActivity | undefined>;
  /** A person's activity, the latest first, before a time for the next page. */
  activities(workspace: string, person: string, filter: { before?: number; limit: number }): Promise<StoredActivity[]>;
  /** Marks an entry of the person's undone, once: answers false when it was undone already or is not theirs. */
  markUndone(workspace: string, person: string, id: string, at: number, by: string): Promise<boolean>;
  failure(workspace: string, person: string, key: string): Promise<StoredFailure | undefined>;
  /** Keeps a failure under its key, replacing what was kept under it. */
  putFailure(failure: StoredFailure): Promise<void>;
  /** A person's failures not resolved, the latest first. */
  failures(workspace: string, person: string): Promise<StoredFailure[]>;
  skill(workspace: string, id: string): Promise<StoredSkill | undefined>;
  /** An organization's skills, of one scope or both, the first made first. */
  skills(workspace: string, scope?: SkillScope): Promise<StoredSkill[]>;
  /** Keeps a skill, new or changed. */
  putSkill(skill: StoredSkill): Promise<void>;
  /** Removes a skill with every person's state of it. Answers whether there was one. */
  removeSkill(workspace: string, id: string): Promise<boolean>;
  /** A person's states of skills. */
  skillStates(workspace: string, person: string): Promise<StoredSkillState[]>;
  /** Keeps a person's state of a skill, replacing the one before. */
  putSkillState(state: StoredSkillState): Promise<void>;
  /** Workspace connectors (BP29). */
  connector(workspace: string, id: string): Promise<StoredConnector | undefined>;
  connectors(workspace: string, filter?: { kind?: WorkspaceConnectorKind }): Promise<StoredConnector[]>;
  putConnector(entry: StoredConnector): Promise<void>;
  removeConnector(workspace: string, id: string): Promise<boolean>;
  /** Reusable specialist assistants / Gems (BP29). */
  gem(workspace: string, id: string): Promise<StoredGem | undefined>;
  gems(workspace: string, scope?: WorkspaceConnectorScope): Promise<StoredGem[]>;
  putGem(entry: StoredGem): Promise<void>;
  removeGem(workspace: string, id: string): Promise<boolean>;
  /** Research reports (BP29). */
  researchReport(workspace: string, id: string): Promise<StoredResearchReport | undefined>;
  researchReports(workspace: string, userId: string, limit: number): Promise<StoredResearchReport[]>;
  putResearchReport(entry: StoredResearchReport): Promise<void>;
  /** Daily spoken briefings (BP29). */
  dailyBriefing(workspace: string, userId: string, day: string): Promise<StoredDailyBriefing | undefined>;
  dailyBriefings(workspace: string, userId: string, limit: number): Promise<StoredDailyBriefing[]>;
  putDailyBriefing(entry: StoredDailyBriefing): Promise<void>;
  atomically<T>(change: (store: CopilotRepository) => Promise<T>): Promise<T>;
}

export const COPILOT_REPOSITORY = token<CopilotRepository>("copilot.repository", "Copilot's conversations and runs");
