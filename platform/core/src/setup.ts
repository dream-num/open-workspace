import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The first set-up (FR1; docs/requirements-first-run.md, decision 0057). The pages a person opens from the terminal's
 * link show the steps of the modules that were installed and no others. A module declares its step in its manifest,
 * as it declares its settings, so that a module installed later brings its step and no list is edited (SET-002).
 * Each step is done by capabilities, so that a script or an outside agent can do the whole set-up without a page
 * (SET-004). What is left of it stays listed at the top of Admin until each step is done or dismissed (SET-003).
 *
 * The page and the server meet here: the declaration, the states, the routes the pages call before anyone is signed
 * in, and the capabilities the steps of the platform's own modules are made of.
 */

/** Who a setup step applies to: the whole deployment, one organization, or one person. */
export const setupStepScopes = ["deployment", "organization", "personal"] as const;
export type SetupStepScope = (typeof setupStepScopes)[number];

/** One step, as its module declares it in `ModuleManifest.setup`. */
export interface SetupStepDeclaration {
  /** `<module>.<name>`, the module's id first: `models.connection`. */
  id: string;
  /** Where it stands among the steps: 10 the administrator, 20 models, 30 the agent, 40 features. */
  order: number;
  /** English, for Admin's list and the terminal. The page says it in the module's messages, `<module>.setup.<name>`. */
  title: string;
  /** One sentence: what it decides, and for a step that can wait, that it can. */
  description: string;
  /** The capabilities that do it, in the order a program calls them. */
  capabilities: string[];
  /** The steps that must be done before this one can be, such as the features after a model. */
  after?: string[];
  /** It cannot be left for later: the administrator's account, without which nobody gets in. */
  required?: true;
  /**
   * Shown only where a loaded module declares a use of a model of one of these kinds (platform/server-core models.ts):
   * no speech model without a module that listens.
   */
  useKinds?: string[];
  /** What is absent while the step waits, said beside it when it was left for later: "Voice input waits for it." */
  meanwhile?: string;
  /** The deployment's to decide, not an organization's: shown to the deployment's administrators alone, as a connection to models is. */
  deployment?: true;
  /** Scope of the step: deployment-wide, organization-wide, or personal to one signed-in member. */
  scope?: SetupStepScope;
}

/** The ids of the steps the platform's own modules declare, for the pages that draw them and the servers that declare them. */
export const platformSteps = {
  administrator: "identity.administrator",
  interface: "admin.interface",
  connection: "models.connection",
  speech: "models.speech",
  agent: "copilot.agent",
  features: "models.features",
  starterPack: "organization.starterPack",
} as const;

/**
 * What a session the set-up link started may call until the deployment has an administrator who can sign in (FR1):
 * the administrator's step, its own account's ways in, and the list of steps. Everything else is refused for it, on
 * every channel and every route, so that whoever held an earlier link keeps nothing of it.
 */
export const setupSessionCapabilities: readonly string[] = ["identity.setup.administrator", "identity.account.get", "admin.setup.get"];

/** Where a step stands for an organization. `todo` is never stored: it is what a step is until it is changed. */
export const setupStates = ["todo", "done", "later", "dismissed"] as const;
export type SetupStepState = (typeof setupStates)[number];

/** A step with its state, as `admin.setup.get` answers it. */
export interface SetupStepView extends SetupStepDeclaration {
  module: string;
  state: SetupStepState;
  changedAt?: number;
  changedBy?: { id: string; name: string };
  /** The steps of `after` that are not done yet. */
  waitingFor: string[];
}

export interface SetupView {
  steps: SetupStepView[];
  /** How many steps are neither done nor dismissed. */
  left: number;
}

/** The first-day page and programs use the actual file ids in the caller's personal Drive. */
export type FirstDaySamples =
  | { state: "new" | "withdrawn"; guide?: never; checklist?: never; checklistUpdates?: never; setupAvailable?: never }
  | { state: "active"; guide?: string; checklist?: string; checklistUpdates?: "snapshot" | "paused"; setupAvailable?: true };

const sampleInput = { type: "object", properties: {}, additionalProperties: false } as const;
const sampleFields = {
  checklistUpdates: { enum: ["snapshot", "paused"], description: "Snapshot means this collaborative editor cannot guard its save. Paused means this caller’s sheet no longer qualifies for automatic updates." },
  setupAvailable: { const: true, description: "The signed-in person can open Admin Setup for current steps when this sheet cannot update." },
  guide: { type: "string", minLength: 1, description: "The accessible getting-started document's id in personal Drive." },
  checklist: { type: "string", minLength: 1, description: "The accessible setup checklist sheet's id in personal Drive." },
};
const withdrawnSamples = {
  type: "object", required: ["state"], additionalProperties: false, properties: { state: { const: "withdrawn" } },
};
const sampleView = (states: FirstDaySamples["state"][]): JsonSchema => ({
  type: "object", required: ["state"], additionalProperties: false, properties: { state: { enum: states }, ...sampleFields },
  if: { properties: { state: { enum: ["new", "withdrawn"] } } },
  then: { properties: { guide: false, checklist: false, checklistUpdates: false, setupAvailable: false } },
  dependencies: { checklistUpdates: ["checklist"], setupAvailable: ["checklistUpdates"] },
});
const sampleOperation = {
  version: 1, module: "drive", execution: "inline", openWorld: false, idempotent: true,
  channels: ["http", "mcp", "cli", "automation"], input: sampleInput,
} as const;

/** FR3 (SET-023, SET-026). Drive supplies the handlers after the shared first-day contract lands. */
export const firstDaySampleCapabilities = {
  get: {
    ...sampleOperation, id: "drive.samples.get", kind: "query", effect: "none", acts: [{ act: "reach", resource: "drive.file" }], requires: { scopes: ["read"] },
    description: "Reads the caller's first-day sample set in the current organization without creating files. An active set names only its remaining accessible files in personal Drive.",
    output: sampleView(["new", "active", "withdrawn"]),
  },
  ensure: {
    ...sampleOperation, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, id: "drive.samples.ensure", kind: "command", effect: "write", acts: [{ act: "create", resource: "drive.file", undo: "drive.file.trash" }, { act: "edit", resource: "drive.file" }], requires: { scopes: ["write"] },
    description: "Makes the caller's getting-started document and setup checklist in personal Drive once, using only setup steps the caller can read without a model. A retry recovers the same set. Opening the existing set as its person also reconciles private checklist rows where the editor supports a guarded save. Withdrawn samples stay withdrawn.",
    output: sampleView(["active", "withdrawn"]),
  },
  remove: {
    ...sampleOperation, id: "drive.samples.remove", kind: "command", effect: "destructive", acts: [{ act: "trash", resource: "drive.file" }], requires: { scopes: ["write"] },
    description: "Withdraws the caller's first-day samples in the current organization, trashing only the registered files still in their personal Drive and eligible to trash. Repeating the call leaves the set withdrawn.",
    output: withdrawnSamples,
  },
} as const satisfies Record<string, CapabilityDefinition>;

/** What the server tells a page before anyone is signed in (`setupRoutes.state`). */
export interface SetupState {
  /** Whether the first administrator exists. From then on nothing more is told without signing in. */
  administrator: boolean;
  /** Until then, the installed steps in their order, without their states. */
  steps?: Pick<SetupStepDeclaration, "id" | "order" | "title" | "description" | "required">[];
}

export const setupRoutes = {
  /** GET: the `SetupState`. */
  state: `${API}/setup`,
  /**
   * POST `{ token }`: takes the link the server printed, once, and starts the session of the person who makes the
   * administrator. 200 with `{ step: "done" }` and the session's cookie; 404 with an `AccountError` for a link used,
   * withdrawn or ended. Only from the workspace's own page, or a program that names its origin.
   */
  begin: `${API}/setup/begin`,
};

/** The address the terminal prints: the page reads the link from it and takes it out of the address at once. */
export const setupLink = (origin: string, token: string) => `${origin}/#/setup/${token}`;

const stepId = { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][A-Za-z0-9]*$", description: "A step's id, as admin.setup.get lists it." } as const;
const stepSchema: JsonSchema = {
  type: "object", required: ["id", "module", "order", "title", "description", "capabilities", "state", "waitingFor"],
  properties: {
    id: { type: "string" }, module: { type: "string" }, order: { type: "number" }, title: { type: "string" }, description: { type: "string" },
    capabilities: { type: "array", items: { type: "string" } }, after: { type: "array", items: { type: "string" } }, required: { type: "boolean" },
    useKinds: { type: "array", items: { type: "string" } }, meanwhile: { type: "string" }, deployment: { type: "boolean", description: "The deployment's administrators' alone." },
    scope: { enum: [...setupStepScopes], description: "Who this step applies to: the deployment, an organization, or a person." },
    state: { enum: [...setupStates] }, changedAt: { type: "number" },
    changedBy: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    waitingFor: { type: "array", items: { type: "string" }, description: "The steps it needs that are not done yet." },
  },
};
const viewSchema: JsonSchema = {
  type: "object", required: ["steps", "left"],
  properties: { steps: { type: "array", items: stepSchema }, left: { type: "integer", description: "Steps neither done nor dismissed." } },
};
const changeInput = { type: "object", required: ["step"], additionalProperties: false, properties: { step: stepId } } as const;
const administration = { version: 1, execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, administrative: true } as const;
const modelRef: JsonSchema = {
  type: "object", required: ["connection", "model"], additionalProperties: false,
  properties: { connection: { type: "string" }, model: { type: "string" } },
};

/** The capabilities of the set-up that belong to the platform's own modules, defined once for page and server. */
export const setupCapabilities = {
  get: {
    ...administration, module: "admin", id: "admin.setup.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "admin.setup" }],
    description: "Lists the steps of the first set-up that the installed modules declare, in order, for the caller's organization (a step of the deployment's only to its administrators): each with what it decides, the capabilities that do it in the order to call them, whether it is required, its state (todo, done, later, dismissed), who changed it and when, the steps it waits for, and what is absent while it waits. `left` counts the steps neither done nor dismissed. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: viewSchema,
  },
  defer: {
    ...administration, module: "admin", id: "admin.setup.step.defer", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "admin.setup", target: "step" }],
    description: "Leaves a step of the first set-up for later: it stays in the list at the top of Admin as left for later, what was entered is kept, and what depends on it says it waits. Refused for a required step. For the organization's administrators.",
    input: changeInput, output: stepSchema,
  },
  dismiss: {
    ...administration, module: "admin", id: "admin.setup.step.dismiss", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "admin.setup", target: "step", undo: "admin.setup.step.reopen" }],
    description: "Takes a step of the first set-up off the list at the top of Admin, without doing it. Nothing it would have set changes. Refused for a required step. For the organization's administrators.",
    input: changeInput, output: stepSchema,
  },
  reopen: {
    ...administration, module: "admin", id: "admin.setup.step.reopen", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "admin.setup", target: "step" }],
    description: "Puts a step of the first set-up that was left for later or dismissed back into the list as to do. A step its module says is done stays done. For the organization's administrators.",
    input: changeInput, output: stepSchema,
  },
  administrator: {
    ...administration, module: "identity", id: "identity.setup.administrator", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "identity.account" }],
    description: "The first step of the set-up: makes the deployment's first administrator's account from the session the set-up link started (POST /workspace-api/setup/begin), with their name and their address, which is taken as verified; names the organization and sets its language, formats and time zone. Every set-up link left stops working. The account's way in is added next on the same session, as a signed-in person adds one: a password (PUT /workspace-api/account/password) or a passkey, so that no secret is a capability's input; the step is done once it has one. Refused once an administrator exists.",
    input: {
      type: "object", required: ["name", "email", "organization"], additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100, description: "The administrator's name." },
        email: { type: "string", minLength: 3, maxLength: 320, description: "The address they sign in with." },
        organization: { type: "string", minLength: 1, maxLength: 100, description: "The organization's name." },
        uiLocale: { type: "string", maxLength: 35, description: "The organization's interface language, a BCP 47 tag." },
        formatLocale: { type: "string", maxLength: 35, description: "Its format region, a BCP 47 tag." },
        timeZone: { type: "string", maxLength: 64, description: "Its time zone, an IANA name." },
      },
    },
    output: {
      type: "object", required: ["account", "email", "organization"],
      properties: {
        account: { type: "string" }, email: { type: "string" },
        organization: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
      },
    },
  },
  finishAgent: {
    ...administration, module: "copilot", id: "copilot.setup.finish", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "admin.setup" }],
    description: "Records that the organization's administrator finished their own Workspace Agent's introduction, including when they keep its defaults. Returns the current copilot.agent step as admin.setup.get lists it. A dismissed step stays dismissed. This action changes only the checklist.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: stepSchema,
  },
  connect: {
    ...administration, module: "models", id: "models.setup.connect", kind: "command", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "models.connection", reaches: ["outside"], undo: "models.connection.remove" }],
    description: "The models step of the set-up: connects a model provider from a preset with its key or its address, and keeps the connection only once a model answered through it. Its models are listed, the most capable chat model is asked to greet the administrator as the workspace's agent, and the answer is the greeting, with the models proposed as the main one, the fast one and the one for speech. A provider that refuses or does not answer keeps nothing, not the key either, and the refusal says why. For the deployment's administrators.",
    input: {
      type: "object", required: ["preset"], additionalProperties: false,
      properties: {
        preset: { type: "string", description: "A preset's id, from models.preset.list." }, name: { type: "string", minLength: 1, maxLength: 80 },
        address: { type: "string", description: "The address of its API, where the preset has none." },
        key: { type: "string", description: "The provider's key: kept sealed once the connection answered, never shown again." },
        language: { type: "string", maxLength: 35, description: "The language the greeting is written in, a BCP 47 tag; the caller's when not given." },
      },
    },
    output: {
      type: "object", required: ["connection", "greeting", "proposal"],
      properties: {
        connection: { type: "object", required: ["id", "name", "preset", "models"], properties: { id: { type: "string" }, name: { type: "string" }, preset: { type: "string" }, models: { type: "integer" } } },
        greeting: { type: "string", description: "The agent's first words: what the model answered." },
        proposal: {
          type: "object", required: ["main"],
          properties: { main: modelRef, fast: modelRef, vision: modelRef, speech: modelRef },
          description: "The models to confirm with models.setup.main and models.setup.speech.",
        },
      },
    },
  },
  main: {
    ...administration, module: "models", id: "models.setup.main", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: "models.use" }],
    description: "Confirms the main model of the set-up: the deployment's default for chat uses, and optional fast, vision, embedding, image and translation defaults. Defaults are what is proposed when an AI feature is turned on; confirming them turns nothing on. For the deployment's administrators.",
    input: {
      type: "object", required: ["main"], additionalProperties: false,
      properties: {
        main: modelRef,
        fast: modelRef,
        vision: modelRef,
        embedding: modelRef,
        image: modelRef,
        translation: modelRef,
        reasoningEffort: { enum: ["off", "low", "medium", "high"], description: "Optional reasoning effort level for the main chat model when supported." },
      },
    },
    output: {
      type: "object", required: ["main"],
      properties: {
        main: modelRef,
        fast: modelRef,
        vision: modelRef,
        embedding: modelRef,
        image: modelRef,
        translation: modelRef,
        reasoningEffort: { enum: ["off", "low", "medium", "high"] },
      },
    },
  },
  speech: {
    ...administration, module: "models", id: "models.setup.speech", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: "models.use" }],
    description: "Confirms the voice models of the set-up: the deployment's default for transcription (`model`), and optionally for text-to-speech reading aloud (`speech`). It turns nothing on. For the deployment's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        model: modelRef,
        speech: modelRef,
      },
    },
    output: {
      type: "object",
      properties: {
        model: modelRef,
        speech: modelRef,
      },
    },
  },
  connectSpeech: {
    ...administration, module: "models", id: "models.setup.connectspeech", kind: "command", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "models.connection", reaches: ["outside"], undo: "models.connection.remove" }],
    description: "Connects a speech-to-text (`transcription`, default) or text-to-speech reading-aloud (`speech`) provider in place during setup using a preset and its key or address, runs a live audio probe before persisting anything, and keeps the connection only once a matching voice model answered through it. Returns the new connection, configured model, kind, and probe timing. A provider that refuses or fails the live probe keeps nothing, not the key either. For the deployment's administrators.",
    input: {
      type: "object", required: ["preset"], additionalProperties: false,
      properties: {
        preset: { type: "string", description: "A preset's id, from models.preset.list." },
        kind: { enum: ["transcription", "speech"], description: "Voice model role to probe and configure: transcription (speech-to-text, default) or speech (text-to-speech reading aloud)." },
        name: { type: "string", minLength: 1, maxLength: 80, description: "Optional display name for the new voice provider connection." },
        address: { type: "string", description: "The address of its API, where the preset has none." },
        key: { type: "string", description: "The provider's key: kept sealed once the live voice probe succeeded, never shown again." },
        model: { type: "string", minLength: 1, maxLength: 160, description: "Optional specific transcription or text-to-speech model id to probe and configure." },
        language: { type: "string", maxLength: 35, description: "Optional BCP 47 language tag used during the transcription probe." },
      },
    },
    output: {
      type: "object", required: ["connection", "model", "probe"], additionalProperties: false,
      properties: {
        kind: { enum: ["transcription", "speech"], description: "Which voice model role was configured." },
        connection: {
          type: "object", required: ["id", "name", "preset", "models"], additionalProperties: false,
          properties: { id: { type: "string" }, name: { type: "string" }, preset: { type: "string" }, models: { type: "integer" } },
        },
        model: modelRef,
        probe: {
          type: "object", required: ["ok", "latencyMs"], additionalProperties: false,
          properties: {
            ok: { type: "boolean", description: "Whether the live voice probe succeeded." },
            latencyMs: { type: "integer", minimum: 0, description: "Round-trip duration of the voice probe in milliseconds." },
            transcript: { type: "string", description: "Transcript text returned by a transcription probe, when non-empty." },
          },
        },
      },
    },
  },
} as const satisfies Record<string, CapabilityDefinition>;

/** What Admin publishes when a step's stored state changes. */
export const setupStepChanged: EventDefinition = {
  type: "admin.setup.step.changed", version: 1, resource: "admin.setup",
  description: "A step of the first set-up was done, left for later, dismissed or put back. `state` is what it is now.",
  data: { type: "object", required: ["step", "state"], properties: { step: { type: "string" }, state: { enum: [...setupStates] } } },
};

/* ---- Personal onboarding for every member joining an organization ---- */

/** Ordered steps in a person's onboarding inside an organization. */
export const personalOnboardingSteps = ["profile", "agent", "skills"] as const;
export type PersonalOnboardingStep = (typeof personalOnboardingSteps)[number];

/** Lifecycle state of a person's onboarding in one organization. */
export const personalOnboardingStates = ["pending", "in_progress", "deferred", "completed"] as const;
export type PersonalOnboardingState = (typeof personalOnboardingStates)[number];

/** The caller's personal onboarding progress in the active organization. */
export interface PersonalOnboardingView {
  workspace: string;
  userId: string;
  state: PersonalOnboardingState;
  completedSteps: PersonalOnboardingStep[];
  remainingSteps: PersonalOnboardingStep[];
  updatedAt?: number;
}

export const personalOnboardingViewSchema: JsonSchema = {
  type: "object",
  required: ["workspace", "userId", "state", "completedSteps", "remainingSteps"],
  additionalProperties: false,
  properties: {
    workspace: { type: "string", description: "The active organization id." },
    userId: { type: "string", description: "The signed-in member's user id." },
    state: { enum: [...personalOnboardingStates], description: "Current personal onboarding state." },
    completedSteps: { type: "array", items: { enum: [...personalOnboardingSteps] }, description: "Steps the member has completed." },
    remainingSteps: { type: "array", items: { enum: [...personalOnboardingSteps] }, description: "Steps not yet completed, in display order." },
    updatedAt: { type: "number", description: "Epoch milliseconds when the onboarding record last changed." },
  },
};

const personalOnboardingBase = {
  version: 1,
  module: "identity",
  execution: "inline",
  openWorld: false,
  channels: ["http", "mcp", "cli", "automation"],
} as const;

/** Capabilities for reading and advancing the signed-in person's onboarding in the active organization. */
export const personalOnboardingCapabilities = {
  get: {
    ...personalOnboardingBase,
    id: "identity.onboarding.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.account" }],
    description: "Reads the signed-in member's personal onboarding progress in the active organization, including its overall state, completed steps, remaining steps, and last update timestamp.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: personalOnboardingViewSchema,
  },
  completeStep: {
    ...personalOnboardingBase,
    id: "identity.onboarding.step.complete",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Marks one personal onboarding step (profile, agent, or skills) complete for the signed-in member in the active organization, transitions state to in_progress or completed when all steps are done, and returns the updated onboarding view.",
    input: {
      type: "object",
      required: ["step"],
      additionalProperties: false,
      properties: {
        step: { enum: [...personalOnboardingSteps], description: "The personal onboarding step to mark complete." },
      },
    },
    output: personalOnboardingViewSchema,
  },
  finish: {
    ...personalOnboardingBase,
    id: "identity.onboarding.finish",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Marks the signed-in member's personal onboarding completed in the active organization, even if optional steps were skipped, and returns the updated onboarding view.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: personalOnboardingViewSchema,
  },
  defer: {
    ...personalOnboardingBase,
    id: "identity.onboarding.defer",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Defers the signed-in member's personal onboarding for later in the active organization while keeping any already-completed steps intact, and returns the updated onboarding view.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: personalOnboardingViewSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

/** Published when a member's personal onboarding state or completed steps change in an organization. */
export const personalOnboardingChanged: EventDefinition = {
  type: "identity.onboarding.changed",
  version: 1,
  resource: "identity.account",
  audience: "actor",
  flowSubjectRead: true,
  description: "A person's personal onboarding state or completed steps changed in an organization.",
  data: {
    type: "object",
    additionalProperties: false,
    required: ["userId", "state", "completedSteps"],
    properties: {
      userId: { type: "string", description: "The account's user id." },
      state: { enum: [...personalOnboardingStates], description: "The onboarding state now." },
      completedSteps: { type: "array", items: { enum: [...personalOnboardingSteps] }, description: "The steps completed so far." },
      step: { enum: [...personalOnboardingSteps], description: "The step that was just completed, when applicable." },
    },
  },
};
