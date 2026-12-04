import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * In-call interaction: polls, quick quizzes, Q&A queue, emoji reactions and breakout rooms (MA7;
 * requirements-agent-host, AGH-160 to AGH-165, AGH-045, AGH-046; HAT-51 to HAT-55; issue #1020).
 *
 * - Every feature is built for people and programs first with no model (AGH-160, AGP-072). The hosting agent
 *   operates the same capabilities through HOST_ACTS under its appointment.
 * - Individual emoji reactions are ephemeral live messages that stay off the business event bus and out of
 *   persistent storage (AGH-046). Aggregate counts never expose who reacted (AGH-163, HAT-54).
 * - Anonymous polls and anonymous quick quizzes never include voter identity in results or scores.
 * - Breakout rooms follow Google Meet's limits: up to 100 rooms and a 30-second countdown (AGH-164).
 */

/** Standard emoji set for in-call reactions (Google Meet's 9 reactions, docs/ui/meet.md). */
export const REACTION_EMOJIS = ["💖", "👍", "🎉", "👏", "😂", "😮", "😢", "🤔", "👎"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export const INTERACTION_LIMITS = {
  /** Poll and quiz options (requirements-agent-host, section 8). */
  minPollOptions: 2,
  maxPollOptions: 10,
  maxPollQuestionLength: 300,
  maxPollOptionLength: 150,
  maxQuizExplanationLength: 500,
  /** Q&A queue limits. */
  maxQuestionLength: 1000,
  maxAnswerLength: 2000,
  /** Reaction rate limit per participant (token bucket). */
  reactionBurst: 5,
  reactionPerSecond: 2,
  reactionWindowSeconds: 60,
  reactionMaxWindowSeconds: 300,
  reactionRecentMs: 10_000,
  /** Breakout rooms limits (Google Meet: 100 rooms, 30-second countdown; AGH-164). */
  maxBreakoutRooms: 100,
  maxBreakoutNameLength: 100,
  defaultCountdownSeconds: 30,
  maxCountdownSeconds: 300,
  maxBreakoutDurationSeconds: 14_400,
  maxBroadcastLength: 1000,
  maxHelpMessageLength: 500,
} as const;

/* ---- Polls & Quick Quizzes (AGH-161, AGH-165) ---- */

export const pollKinds = ["poll", "quiz"] as const;
export type PollKind = (typeof pollKinds)[number];

export const pollStates = ["open", "closed"] as const;
export type PollState = (typeof pollStates)[number];

export interface PollOptionView {
  id: string;
  text: string;
  /** Number of votes for this option; omitted if results are hidden from non-hosts while open. */
  votes?: number;
  /** Names of voters for named polls when results are visible; NEVER present on anonymous polls. */
  voters?: { id: string; name: string }[];
  /** Whether this option is a correct answer; revealed on close for quizzes (and visible to hosts). */
  correct?: boolean;
}

export interface QuizScoreEntry {
  userId: string;
  name: string;
  correct: boolean;
  score: number;
}

export interface QuizSummary {
  totalResponses: number;
  correctCount: number;
  /** Percentage of correct responses (0..100). */
  accuracy: number;
  /** Individual participant scores for named quizzes once closed; NEVER present on anonymous quizzes. */
  scores?: QuizScoreEntry[];
}

export interface PollView {
  id: string;
  call: string;
  kind: PollKind;
  question: string;
  options: PollOptionView[];
  multipleChoice: boolean;
  anonymous: boolean;
  showResults: boolean;
  state: PollState;
  totalVotes: number;
  hasVoted: boolean;
  /** Correct option IDs for quizzes: visible to hosts while open, revealed to everyone on close. */
  correctOptionIds?: string[];
  /** Optional quiz explanation: visible to hosts while open, revealed to everyone on close. */
  explanation?: string;
  /** Quiz score summary: populated for quizzes when results are visible or closed. */
  quizSummary?: QuizSummary;
  createdBy: { id: string; name: string };
  createdAt: number;
  closedAt?: number;
}

/* ---- Q&A Queue (AGH-162) ---- */

export const questionStates = ["open", "answered", "hidden"] as const;
export type QuestionState = (typeof questionStates)[number];

export const questionSorts = ["popular", "oldest", "newest"] as const;
export type QuestionSort = (typeof questionSorts)[number];

export interface QuestionView {
  id: string;
  call: string;
  text: string;
  anonymous: boolean;
  /** Omitted for anonymous questions. */
  author?: { id: string; name: string };
  state: QuestionState;
  upvotes: number;
  upvotedByMe: boolean;
  answerText?: string;
  answeredBy?: { id: string; name: string };
  assignedTo?: { id: string; name: string };
  answeredAt?: number;
  createdAt: number;
}

/* ---- Emoji Reactions (AGH-163) ---- */

export interface CallReaction {
  id: string;
  emoji: ReactionEmoji;
  at: number;
  /** Shown on the live stage for people; NEVER returned to agents in reaction summaries (AGH-163). */
  senderName?: string;
}

export interface ReactionSummary {
  enabled: boolean;
  windowSeconds: number;
  total: number;
  counts: Record<string, number>;
  /** Ephemeral recent reactions for human in-call display when signaling is absent; NEVER populated for agents. */
  recent?: CallReaction[];
}

/* ---- Breakout Rooms (AGH-164) ---- */

export const breakoutStates = ["none", "draft", "open", "closing", "closed"] as const;
export type BreakoutState = (typeof breakoutStates)[number];

export interface BreakoutRoomView {
  id: string;
  name: string;
  /** Underlying RTC call ID while open or closing. */
  callId?: string;
  participants: { id: string; name: string }[];
  help?: { requestedAt: number; by: { id: string; name: string }; message?: string };
}

export interface BreakoutBroadcastView {
  id: string;
  text: string;
  by: { id: string; name: string };
  at: number;
}

export interface BreakoutSessionView {
  call: string;
  state: BreakoutState;
  rooms: BreakoutRoomView[];
  broadcasts: BreakoutBroadcastView[];
  openedAt?: number;
  endsAt?: number;
  countdownSeconds: number;
  remainingSeconds?: number;
  inCountdown: boolean;
  closedAt?: number;
  /** The breakout room ID the caller is currently assigned to, if any. */
  myRoom?: string;
}

export const isReactionEmoji = (value: string): value is ReactionEmoji =>
  (REACTION_EMOJIS as readonly string[]).includes(value);

/* ---- JSON Schemas (flat, MCP-safe: no top-level oneOf/anyOf/allOf) ---- */

const id = { type: "string", minLength: 1, maxLength: 64 } as const;
const callIdSchema = { ...id, description: "The call's id, from meet.session.join, rtc.call.list or an rtc event." } as const;
const personRefSchema = {
  type: "object", required: ["id", "name"],
  properties: { id: { type: "string" }, name: { type: "string" } },
} as const;

export const pollOptionViewSchema = {
  type: "object", required: ["id", "text"],
  properties: {
    id: { type: "string" },
    text: { type: "string" },
    votes: { type: "integer", minimum: 0 },
    voters: { type: "array", items: personRefSchema },
    correct: { type: "boolean" },
  },
} as const satisfies JsonSchema;

export const quizSummarySchema = {
  type: "object", required: ["totalResponses", "correctCount", "accuracy"],
  properties: {
    totalResponses: { type: "integer", minimum: 0 },
    correctCount: { type: "integer", minimum: 0 },
    accuracy: { type: "integer", minimum: 0, maximum: 100 },
    scores: {
      type: "array",
      items: {
        type: "object", required: ["userId", "name", "correct", "score"],
        properties: { userId: { type: "string" }, name: { type: "string" }, correct: { type: "boolean" }, score: { type: "integer", minimum: 0, maximum: 100 } },
      },
    },
  },
} as const satisfies JsonSchema;

export const pollViewSchema = {
  type: "object",
  required: ["id", "call", "kind", "question", "options", "multipleChoice", "anonymous", "showResults", "state", "totalVotes", "hasVoted", "createdBy", "createdAt"],
  properties: {
    id: { type: "string" },
    call: { type: "string" },
    kind: { enum: [...pollKinds] },
    question: { type: "string" },
    options: { type: "array", items: pollOptionViewSchema },
    multipleChoice: { type: "boolean" },
    anonymous: { type: "boolean" },
    showResults: { type: "boolean" },
    state: { enum: [...pollStates] },
    totalVotes: { type: "integer", minimum: 0 },
    hasVoted: { type: "boolean" },
    correctOptionIds: { type: "array", items: { type: "string" } },
    explanation: { type: "string" },
    quizSummary: quizSummarySchema,
    createdBy: personRefSchema,
    createdAt: { type: "integer" },
    closedAt: { type: "integer" },
  },
} as const satisfies JsonSchema;

export const questionViewSchema = {
  type: "object",
  required: ["id", "call", "text", "anonymous", "state", "upvotes", "upvotedByMe", "createdAt"],
  properties: {
    id: { type: "string" },
    call: { type: "string" },
    text: { type: "string" },
    anonymous: { type: "boolean" },
    author: personRefSchema,
    state: { enum: [...questionStates] },
    upvotes: { type: "integer", minimum: 0 },
    upvotedByMe: { type: "boolean" },
    answerText: { type: "string" },
    answeredBy: personRefSchema,
    assignedTo: personRefSchema,
    answeredAt: { type: "integer" },
    createdAt: { type: "integer" },
  },
} as const satisfies JsonSchema;

export const callReactionSchema = {
  type: "object", required: ["id", "emoji", "at"], additionalProperties: false,
  properties: {
    id,
    emoji: { enum: [...REACTION_EMOJIS] },
    at: { type: "integer", minimum: 0 },
    senderName: { type: "string", minLength: 1, maxLength: 120 },
  },
} as const satisfies JsonSchema;

export const reactionSummarySchema = {
  type: "object", required: ["enabled", "windowSeconds", "total", "counts"],
  properties: {
    enabled: { type: "boolean" },
    windowSeconds: { type: "integer", minimum: 1 },
    total: { type: "integer", minimum: 0 },
    counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    recent: { type: "array", items: callReactionSchema },
  },
} as const satisfies JsonSchema;

export const breakoutRoomViewSchema = {
  type: "object", required: ["id", "name", "participants"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    callId: { type: "string" },
    participants: { type: "array", items: personRefSchema },
    help: {
      type: "object", required: ["requestedAt", "by"],
      properties: { requestedAt: { type: "integer" }, by: personRefSchema, message: { type: "string" } },
    },
  },
} as const satisfies JsonSchema;

export const breakoutBroadcastViewSchema = {
  type: "object", required: ["id", "text", "by", "at"],
  properties: { id: { type: "string" }, text: { type: "string" }, by: personRefSchema, at: { type: "integer" } },
} as const satisfies JsonSchema;

export const breakoutSessionViewSchema = {
  type: "object", required: ["call", "state", "rooms", "broadcasts", "countdownSeconds", "inCountdown"],
  properties: {
    call: { type: "string" },
    state: { enum: [...breakoutStates] },
    rooms: { type: "array", items: breakoutRoomViewSchema },
    broadcasts: { type: "array", items: breakoutBroadcastViewSchema },
    openedAt: { type: "integer" },
    endsAt: { type: "integer" },
    countdownSeconds: { type: "integer", minimum: 0 },
    remainingSeconds: { type: "integer", minimum: 0 },
    inCountdown: { type: "boolean" },
    closedAt: { type: "integer" },
    myRoom: { type: "string" },
  },
} as const satisfies JsonSchema;

/* ---- Capability Definitions (AGH-045) ---- */

const base = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;
const write = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
const read = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;

const hostAct: CapabilityAct[] = [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }];
const participateAct: CapabilityAct[] = [{ act: "participate", resource: "rtc.call", target: "call", reaches: ["people"] }];
const readAct: CapabilityAct[] = [{ act: "read", resource: "rtc.call", target: "call" }];

export const interactionCapabilities = {
  pollCreate: {
    ...write, id: "meet.poll.create", idempotent: false, acts: hostAct,
    description: "Creates and opens a poll or quick quiz in a running call, as a host, co-host or appointed hosting agent. Supports 2 to 10 options, single or multiple choice, named or anonymous voting, and for quick quizzes (kind: \"quiz\") one or more correct option indices whose answers and score summary reveal on close.",
    input: {
      type: "object", required: ["call", "question", "options"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        kind: { enum: [...pollKinds], description: "poll (default) or quiz." },
        question: { type: "string", minLength: 1, maxLength: INTERACTION_LIMITS.maxPollQuestionLength, description: "The poll or quiz question." },
        options: {
          type: "array", minItems: INTERACTION_LIMITS.minPollOptions, maxItems: INTERACTION_LIMITS.maxPollOptions,
          items: { type: "string", minLength: 1, maxLength: INTERACTION_LIMITS.maxPollOptionLength },
          description: "Between 2 and 10 answer choices.",
        },
        multipleChoice: { type: "boolean", description: "True to allow choosing several options; false (default) for one choice." },
        anonymous: { type: "boolean", description: "True so no voter identity is stored with ballots or shown in results or quiz scores." },
        showResults: { type: "boolean", description: "Whether vote counts are visible to everyone while the poll is open (default true for polls, false for quizzes)." },
        correctOptions: {
          type: "array", minItems: 1, maxItems: INTERACTION_LIMITS.maxPollOptions,
          items: { type: "integer", minimum: 0, maximum: INTERACTION_LIMITS.maxPollOptions - 1 },
          description: "Required for quizzes: 0-based indices into options naming the right answer(s).",
        },
        explanation: { type: "string", maxLength: INTERACTION_LIMITS.maxQuizExplanationLength, description: "Optional explanation revealed when a quiz closes." },
      },
    },
    output: { type: "object", required: ["poll"], properties: { poll: pollViewSchema } },
  },
  pollVote: {
    ...write, id: "meet.poll.vote", idempotent: false, acts: participateAct,
    description: "Submits one vote or quiz answer in an open poll of a call you are admitted to. Each participant votes once per poll; anonymous polls store no voter identity with the ballot.",
    input: {
      type: "object", required: ["call", "poll", "options"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        poll: { ...id, description: "The poll or quiz id." },
        options: {
          type: "array", minItems: 1, maxItems: INTERACTION_LIMITS.maxPollOptions,
          items: id,
          description: "Selected option id(s) from the poll.",
        },
      },
    },
    output: { type: "object", required: ["poll"], properties: { poll: pollViewSchema } },
  },
  pollClose: {
    ...write, id: "meet.poll.close", idempotent: true, acts: hostAct,
    description: "Closes a poll or quick quiz in a call, as a host, co-host or appointed hosting agent, revealing results (and for quizzes, the correct answers and score summary without leaking individual answers when anonymous).",
    input: {
      type: "object", required: ["call", "poll"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        poll: { ...id, description: "The poll or quiz id." },
        showResults: { type: "boolean", description: "Whether to share results with all participants (default true)." },
      },
    },
    output: { type: "object", required: ["poll"], properties: { poll: pollViewSchema } },
  },
  pollGet: {
    ...read, id: "meet.poll.get", acts: readAct,
    description: "Reads one poll/quiz or lists all polls and quizzes in a call you are or were part of. Anonymous polls never include voter identities; open quizzes hide correct answers from non-hosts.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        poll: { ...id, description: "Optional poll or quiz id to fetch a single item." },
        kind: { enum: [...pollKinds], description: "Optional filter: poll or quiz." },
      },
    },
    output: {
      type: "object", required: ["polls"],
      properties: { poll: pollViewSchema, polls: { type: "array", items: pollViewSchema } },
    },
  },

  questionSubmit: {
    ...write, id: "meet.question.submit", idempotent: false, acts: participateAct,
    description: "Submits a named or anonymous question to the call's Q&A queue as an admitted participant, returning the created question item.",
    input: {
      type: "object", required: ["call", "text"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        text: { type: "string", minLength: 1, maxLength: INTERACTION_LIMITS.maxQuestionLength, description: "The question text." },
        anonymous: { type: "boolean", description: "True to omit the submitter's name from the Q&A queue." },
      },
    },
    output: { type: "object", required: ["question"], properties: { question: questionViewSchema } },
  },
  questionList: {
    ...read, id: "meet.question.list", acts: readAct,
    description: "Lists questions in a call's Q&A queue sorted by upvotes and time (default: popular). Non-hosts do not see hidden questions.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        state: { enum: ["all", ...questionStates], description: "Optional state filter (default all visible)." },
        sort: { enum: [...questionSorts], description: "popular (upvotes desc, oldest first), oldest, or newest." },
      },
    },
    output: { type: "object", required: ["questions"], properties: { questions: { type: "array", items: questionViewSchema } } },
  },
  questionVote: {
    ...write, id: "meet.question.vote", idempotent: true, acts: participateAct,
    description: "Upvotes or removes your upvote on a question in a call's Q&A queue, as an admitted participant.",
    input: {
      type: "object", required: ["call", "question"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        question: { ...id, description: "The question id." },
        upvote: { type: "boolean", description: "True to upvote (default), false to remove your upvote." },
      },
    },
    output: { type: "object", required: ["question"], properties: { question: questionViewSchema } },
  },
  questionAnswer: {
    ...write, id: "meet.question.answer", idempotent: true, acts: hostAct,
    description: "Marks a question in the Q&A queue as answered, optionally recording an answer or assigning it to a participant, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call", "question"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        question: { ...id, description: "The question id." },
        answer: { type: "string", maxLength: INTERACTION_LIMITS.maxAnswerLength, description: "Optional written answer." },
        assignedTo: { ...id, description: "Optional participant user id to whom the question was handed." },
      },
    },
    output: { type: "object", required: ["question"], properties: { question: questionViewSchema } },
  },
  questionHide: {
    ...write, id: "meet.question.hide", idempotent: true, acts: hostAct,
    description: "Hides (dismisses) or restores a question in a call's Q&A queue, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call", "question"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        question: { ...id, description: "The question id." },
        hidden: { type: "boolean", description: "True to hide/dismiss (default), false to restore to open." },
      },
    },
    output: { type: "object", required: ["question"], properties: { question: questionViewSchema } },
  },

  reactionSend: {
    ...write, id: "meet.reaction.send", idempotent: false,
    acts: [{ act: "react", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Sends an ephemeral emoji reaction from the allowed set to everyone in a running call, rate-limited and off the business event bus. Refused when the host has turned reactions off.",
    input: {
      type: "object", required: ["call", "emoji"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        emoji: { enum: [...REACTION_EMOJIS], description: "One of the allowed reaction emojis." },
      },
    },
    output: { type: "object", required: ["reaction"], properties: { reaction: callReactionSchema } },
  },
  reactionSet: {
    ...write, id: "meet.reaction.set", idempotent: true, acts: hostAct,
    description: "Turns emoji reactions on or off for a call, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call", "enabled"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        enabled: { type: "boolean", description: "True to allow reactions, false to disable them." },
      },
    },
    output: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } },
  },
  reactionSummary: {
    ...read, id: "meet.reaction.summary", acts: readAct,
    description: "Reads whether reactions are enabled and the aggregate emoji reaction counts in a recent time window. Never reveals who reacted to an agent (AGH-163).",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        windowSeconds: { type: "integer", minimum: 1, maximum: INTERACTION_LIMITS.reactionMaxWindowSeconds, description: "Lookback window in seconds (default 60)." },
      },
    },
    output: reactionSummarySchema,
  },

  breakoutCreate: {
    ...write, id: "meet.breakout.create", idempotent: false, acts: hostAct,
    description: "Creates up to 100 breakout rooms for a running call (optionally auto-splitting admitted participants at random), as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        count: { type: "integer", minimum: 1, maximum: INTERACTION_LIMITS.maxBreakoutRooms, description: "Number of rooms to create (1 to 100)." },
        names: {
          type: "array", minItems: 1, maxItems: INTERACTION_LIMITS.maxBreakoutRooms,
          items: { type: "string", minLength: 1, maxLength: INTERACTION_LIMITS.maxBreakoutNameLength },
          description: "Optional explicit room names; overrides count when provided.",
        },
        shuffle: { type: "boolean", description: "True to randomly auto-split admitted participants across the rooms." },
        includeHosts: { type: "boolean", description: "When shuffling, whether to include hosts/co-hosts in random assignment (default false)." },
      },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
  breakoutAssign: {
    ...write, id: "meet.breakout.assign", idempotent: true, acts: hostAct,
    description: "Assigns admitted call participants to breakout rooms by hand or at random (shuffle), as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        assignments: {
          type: "array", maxItems: INTERACTION_LIMITS.maxBreakoutRooms,
          items: {
            type: "object", required: ["room", "users"], additionalProperties: false,
            properties: {
              room: id,
              users: { type: "array", maxItems: 500, items: id },
            },
          },
          description: "Room-to-user-id assignments; each user is placed in at most one room.",
        },
        shuffle: { type: "boolean", description: "True to randomly redistribute admitted participants across existing rooms." },
        includeHosts: { type: "boolean", description: "When shuffling, whether to include hosts/co-hosts (default false)." },
      },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
  breakoutOpen: {
    ...write, id: "meet.breakout.open", idempotent: true, acts: hostAct,
    description: "Opens breakout rooms as live RTC calls with an optional timer and 30-second countdown, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        durationSeconds: { type: "integer", minimum: 1, maximum: INTERACTION_LIMITS.maxBreakoutDurationSeconds, description: "Optional timer length in seconds." },
        countdownSeconds: { type: "integer", minimum: 0, maximum: INTERACTION_LIMITS.maxCountdownSeconds, description: "Countdown warning before closing in seconds (default 30)." },
      },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
  breakoutBroadcast: {
    ...write, id: "meet.breakout.broadcast", idempotent: false, acts: hostAct,
    description: "Broadcasts a message to all open breakout rooms in a call, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call", "text"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        text: { type: "string", minLength: 1, maxLength: INTERACTION_LIMITS.maxBroadcastLength, description: "Message shown to all breakout rooms." },
      },
    },
    output: { type: "object", required: ["broadcast", "breakout"], properties: { broadcast: breakoutBroadcastViewSchema, breakout: breakoutSessionViewSchema } },
  },
  breakoutHelp: {
    ...write, id: "meet.breakout.help", idempotent: false, acts: participateAct,
    description: "Calls the host for help from an open breakout room, as a participant assigned to that room.",
    input: {
      type: "object", required: ["call", "room"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        room: { ...id, description: "The breakout room id." },
        message: { type: "string", maxLength: INTERACTION_LIMITS.maxHelpMessageLength, description: "Optional note explaining what help is needed." },
      },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
  breakoutClose: {
    ...write, id: "meet.breakout.close", idempotent: true, acts: hostAct,
    description: "Closes all breakout rooms (immediately or after a countdown), ends their breakout calls and returns everyone cleanly to the main call, as a host, co-host or appointed hosting agent.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call: callIdSchema,
        countdownSeconds: { type: "integer", minimum: 0, maximum: INTERACTION_LIMITS.maxCountdownSeconds, description: "Optional countdown before closing; 0 or omitted closes immediately." },
      },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
  breakoutGet: {
    ...read, id: "meet.breakout.get", acts: readAct,
    description: "Reads the current breakout rooms, assignments, timer countdown, help requests and broadcasts for a call.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: { call: callIdSchema },
    },
    output: { type: "object", required: ["breakout"], properties: { breakout: breakoutSessionViewSchema } },
  },
} satisfies Record<string, CapabilityDefinition>;

/* ---- Declared Events (AGH-046) — Reactions intentionally stay off the business bus ---- */

const callRef = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description, resource: "rtc.call", data: { type: "object", required: ["call"], properties: { call: callRef, ...properties } } });

export const interactionEvents: EventDefinition[] = [
  event("meet.poll.opened", "A poll or quick quiz was opened in a call; read it with meet.poll.get.", {
    poll: { type: "string" }, kind: { type: "string", enum: [...pollKinds] }, by: { type: "string" },
  }),
  event("meet.poll.voted", "A vote or quiz answer was recorded in a call poll (carries no voter identity).", {
    poll: { type: "string" }, totalVotes: { type: "integer" },
  }),
  event("meet.poll.closed", "A poll or quick quiz was closed in a call; read its results with meet.poll.get.", {
    poll: { type: "string" }, kind: { type: "string", enum: [...pollKinds] }, totalVotes: { type: "integer" }, by: { type: "string" },
  }),
  event("meet.question.submitted", "A question was submitted to a call's Q&A queue.", {
    question: { type: "string" },
  }),
  event("meet.question.voted", "A question's upvote count changed in a call's Q&A queue.", {
    question: { type: "string" }, upvotes: { type: "integer" },
  }),
  event("meet.question.answered", "A question in a call's Q&A queue was marked answered.", {
    question: { type: "string" }, by: { type: "string" }, assignedTo: { type: "string" },
  }),
  event("meet.question.hidden", "A question in a call's Q&A queue was hidden or restored by a host.", {
    question: { type: "string" }, hidden: { type: "boolean" }, by: { type: "string" },
  }),
  event("meet.breakout.opened", "Breakout rooms were opened for a call.", {
    rooms: { type: "integer" }, endsAt: { type: "integer" }, countdownSeconds: { type: "integer" }, by: { type: "string" },
  }),
  event("meet.breakout.closed", "Breakout rooms were closed and participants returned to the main call.", {
    rooms: { type: "integer" }, by: { type: "string" },
  }),
  event("meet.breakout.help", "A breakout room called the host for help.", {
    room: { type: "string" }, by: { type: "string" }, name: { type: "string" }, message: { type: "string" },
  }),
  event("meet.breakout.broadcast", "A host broadcast a message to all breakout rooms in a call.", {
    broadcast: { type: "string" }, text: { type: "string" }, by: { type: "string" },
  }),
];
