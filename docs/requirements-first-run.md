# Open Workspace supplementary requirements: installing, the first run and the first day

Version: 1.4
Date: 2026-12-08
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, the installer and the command line, identity, the models module, organization, Copilot and the Workspace Agent, Admin, Mail, every module that has a step here, testing

Written in English from the owner's statement of 2026-11-23, which was in Chinese. Installing is one command with the modules chosen in the terminal. The set-up pages that follow depend on what was installed: first the administrator's account, then the models, a main one and one for speech with the rest folded away, then the agent, its picture, name, character, skills and whether it works on its own, then the features and their models, kept to the few that matter, with Copilot helping to set things up once a model works, and then the workspace itself, with a default organization. A first day follows: where the workspace's own mail server was installed a welcome mail arrives, it leads into the workspace, and the person invites a partner to work with. The owner asked that someone who meets Open Workspace find it clever at once: an agent lives in the workspace and takes work off their hands. The owner named OpenClaw's first run as a reference for that feeling; what is taken from it is said where it applies. The choice is recorded in [decision 0057](decisions/0057-first-run-led-by-the-agent.md). Version 1.1, of the same day, records three further answers of the owner: the agent's face is one living style that nobody chooses ([decision 0058](decisions/0058-the-agents-face-is-gaze-and-alive.md)), so SET-012 offers no pictures; the pages are to look ahead rather than follow Google (SET-027); and the workspace keeps accounts of its own ([requirements-accounts.md](requirements-accounts.md)), which settles the first open point. Version 1.2 follows the owner's clarification that the face is adjusted within its style ([decision 0060](decisions/0060-the-agents-face-can-be-adjusted.md)). Version 1.3 follows the owner's change of the library that draws the face ([decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md)): SET-012 and SUT-05 name what is adjusted on it. Version 1.4 records the dual-track setup architecture separating deployment/organization initialization (Track A, `#/setup`) from personal onboarding (Track B, `#/onboarding` and `#/welcome/:id`), High/Medium/Low model intelligence tiers with capability-driven reasoning effort, in-place speech-to-text provider connection and live probing, merged organization AI safety boundaries, model-free Enterprise Starter Packs (including the Policies Team Drive), CSV bulk account activation, and self-service profile and avatar edit policies.

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal

From one command to a workspace in which an agent already works for its person, in minutes and without reading a manual. Every step after the administrator's account can be left for later and found again. Nothing starts because a page was passed: a feature is on because the administrator confirmed it ([decision 0054](decisions/0054-ai-features-are-turned-on.md)).

## 2. Requirements

### 2.1 Installing

**SET-001 P0 One command, choices in the terminal**
`npx @open-workspace/server` asks which features to install, the core ones fixed and a recommended set already chosen, and where data is kept, then installs and starts. The same choices are flags and a file for a script, with no question asked. It ends by printing the address and a link that opens the set-up pages once (ENV-05).

**SET-002 P0 The set-up follows what was installed**
The pages show the steps of the modules installed and no others: no agent without Copilot, no speech model without a module that listens, no welcome mail without the mail server. A step a module contributes is declared in its manifest, as its settings are, so that a module added later brings its step. Until the administrator's account exists, only whoever holds the link gets in, and the link stops working once it does.

**SET-003 P0 Left for later, never lost**
Every step after the administrator's account has "Later". What was entered is kept, and what is left shows as a list at the top of Admin, one line per step with its state, as Google's set-up lists do, until each is done or dismissed. Skipping a step breaks nothing: what depends on it is absent and says what it waits for.

**SET-004 P0 A program can do it all**
Each step is a capability (AGF-001), so the whole set-up can be done from the command line or by an outside agent with the one-time link's proof, and repeated on a second machine from a file.

### 2.2 The dual-track setup model

First-run setup separates deployment and organization initialization (**Track A**, `#/setup`, for administrators) from every member's personal onboarding (**Track B**, `#/onboarding` and `#/welcome/:id`). Every step in Track A carries a declared scope (`deployment`, `organization`, or `personal`) and explicit order so administrators stay in a clear workspace-building flow before onboarding as members, while invited or imported members go directly to Track B without seeing administrative concepts.

#### Track A: Deployment & organization setup (`#/setup`)

Track A runs in declared step order:

1. **Administrator & organization (`identity.administrator`, order `10`, required)** — **SET-010 P0**
   The first page creates the deployment's first administrator (name, verified email address, passkey first or password per ACC-002, or a connected company sign-in service) and names the first organization, making the administrator its owner ([decision 0020](decisions/0020-organizations.md)). Language, format region and time zone are proposed from the browser and confirmed.
2. **Model connection (`models.connection`, order `20`, scope `deployment`)** — **SET-011 P0**
   Choose a provider from presets and enter its key or address. The connection is kept only after a real chat answer returns through it (`models.setup.connect`), shown as the agent's first words on the page; failed providers keep nothing, not the key either. The administrator confirms the primary model (`models.setup.main`) alongside optional lower-cost fast/vision defaults, organized into three administrator-facing intelligence tiers mapped onto the eight named model roles ([decision 0078](decisions/0078-ai-features-follow-role-models.md)): **High** (primary reasoning and complex work: `chat`), **Medium** (balanced and multimodal: `vision`, `translation`, `image`, `speech`), and **Low** (fast, low-cost triage, live transcription, and embeddings: `fast`, `transcription`, `embedding`). An adjustable **reasoning effort** control (`off`, `low`, `medium`, `high`) appears only when the chosen provider family and model accept a reasoning-effort parameter (OpenAI reasoning models, Anthropic Claude 3.7+/4+, Google Gemini 2.5+); providers that distinguish reasoning by model ID (such as DeepSeek direct) or arbitrary OpenAI-compatible endpoints hide the control and receive no unsupported parameter. Without a model, the workspace operates cleanly without AI (`SET-026`, BP70).
3. **Speech-to-text model (`models.speech`, order `25`, scope `deployment`)**
   Shown when a loaded module declares `transcription` uses. If an existing connection lists a transcription model, the administrator confirms it (`models.setup.speech`); otherwise—or when choosing a dedicated speech provider—the step offers an in-place connection form (`models.setup.connectspeech`) limited to OpenAI-compatible `/audio/transcriptions` presets (`openai`, `openrouter`, `qwen`, `openai-compatible`, `self-hosted`) with an optional manual model ID. Before persisting the connection or sealing the key, the server runs a live transcription probe using 0.5 seconds of 16 kHz mono 16-bit PCM/WAV audio and refuses to save on failure.
4. **Organization AI features & safety boundaries (`models.features`, order `30`, scope `organization`)** — **SET-013 P0**
   Lists organization AI features separated by readiness and execution mode (`models.feature.list`, `models.setup.confirm`): **On-demand** features (`runs: "asked"`, pre-ticking only ready recommended features) and **Automatic background** features (`runs: "itself"`, unticked by default with declared outbound data kinds), with batch actions (`Recommended`, `All on-demand`, `Clear all`, plus per-group `Select all` / `Clear`). Features missing a required model role or capability are never pre-ticked and fold into a disabled summary naming the exact missing role or capability. Directly below the feature groups, the step merges the organization's **AI safety boundaries** (`copilot.agentAutonomy`, `copilot.agentProactive`, `copilot.personalSkills`) so organization-wide agent governance is confirmed alongside feature enablement ([decision 0054](decisions/0054-ai-features-are-turned-on.md)).
5. **Workspace starter packs (`organization.starterPack`, order `35`, scope `organization`)**
   Optional selection among 16 bilingual (English and Simplified Chinese) Enterprise Starter Packs (`blank` Clean Slate default, `small-team`, `finance`, `manufacturing`, `engineering`, `sales-support`, `hr-admin`, `legal-procurement`, `retail-ops`, `consulting-agency`, `marketing-brand`, `logistics-supply`, `construction-engineering`, `healthcare-clinic`, `education-training`, and `simulated-company`). Administrators search or filter by category, inspect a live dry-run preview (`organization.starterpack.preview`), selectively toggle components (`departments` and functional organization roles, a governed Organization Shared Drive **Policies** readable by all active members with handbook-grade policy documents and controlled publishing enabled, published organization `skills`, starter and industry `approvals`, and `samples`), and apply (`organization.starterpack.apply`) with zero AI model required (BP70). Every created resource ID is recorded so one-click removal (`organization.starterpack.remove`) cleans only pack-owned items while preserving user-created data.
6. **Personal agent setup step (`copilot.agent`, order `40`, scope `personal`)** — **SET-012 P0**
   Appears under the personal track of `#/setup` so the initial administrator can customize their own Workspace Agent (`copilot.setup.finish`), sharing the same identity card and skills controls as Track B.

**SET-014 P1 Setting up with the agent**
From the moment a model works, a second tab beside the steps offers to do them in conversation (hidden completely when no model is configured per BP70). The agent has the settings of Admin as context, each with its name, what it does, its value and where the value comes from, and proposes changes one at a time; nothing changes until the administrator confirms, each change is the capability Admin's own page calls, and each is in the audit. Three prompts are built in: setting up the company home as a Site; making the organization's groups and inviting its people from a list; and settings that fit a company of this size and country. The tab is optional, and the same help stays in Admin afterwards.

**SET-015 P0 Into the workspace**
The last page opens the workspace, in the default organization, with the agent's panel open and greeting its person (and offering clickable `@skill` starter chips for enabled skills when a model is configured).

#### Track B: Personal onboarding (`#/onboarding` & `#/welcome/:id`)

Every member joining an organization—whether the founding administrator transitioning after Track A, an invited colleague, an SSO/SCIM user, or a CSV-activated employee—has personal onboarding state tracked per `(workspace, userId)` (`identity.onboarding.get`, `identity.onboarding.step.complete`, `identity.onboarding.finish`, `identity.onboarding.defer`; states `pending`, `in_progress`, `deferred`, `completed`; event `identity.onboarding.changed`). Onboarding is always skippable and resumable without blocking workspace access.

1. **Profile (`profile`)**: lets the person confirm or edit their display name, select a built-in office portrait, upload a raster photo (PNG, JPEG, GIF, or WebP up to 2 MiB, verified by magic bytes), or restore the organization default. The self-edit policies are `identity.memberCanEditName` and `identity.memberCanEditAvatar`. Members without a picture use a stable 3D portrait by default. Administrators can select name initials with `identity.defaultAvatarStyle`.
2. **Meet your Agent (`agent`)** — **SET-012 P0**: presents the person's own Workspace Agent as a focused identity card with its living Open Bot Avatar face ([decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md)), direct editable name with shuffle, persona selector, a single row of 7 curated body colors plus a collapsed `More appearance` drawer (shape, custom colors, eye colors, reset, and no-upload rule per [decision 0060](decisions/0060-the-agents-face-can-be-adjusted.md), WSA-001), and an optional collapsible three-exchange greeting chat when a model is ready; skipping keeps defaults.
3. **Work & Skills (`skills`)**: presents a compact two-row summary for personal proactive autonomy (`copilot.agentProactive`, WSA-010, within organization limits WSA-011) and active agent skills (`@skill` chips with quick turn-off and a lazy `SkillPickerModal` covering organization and department-targeted welcome skills via `organization.welcomeSkillDepartments`, 28 bilingual enterprise skill templates across six business domains with locale-matched creation, 1-click open-source `SKILL.md` paste/file import, and model-drafted personal skills; WSA-006).

- **Guest fast-track**: external guests (`role: "guest"`) skip agent and skills configuration and proceed directly from brief profile confirmation (or skip) to their invited document or space.
- **Model-free degradation (BP70 / SET-026)**: when no model is configured, Track B hides model-dependent agent introduction chat, skill drafting, and AI skill pickers cleanly while keeping profile setup and workspace entry complete.

#### Self-service profile policies & CSV bulk activation

- **Profile & avatar edit policies**: organizations control self-service editing through two live settings (`identity.memberCanEditName`, `identity.memberCanEditAvatar`) configurable in Admin › Directory › Directory settings. `identity.memberCanEditAvatar` defaults to `true`. `identity.memberCanEditName` defaults to `true` for standalone accounts and automatically defaults to read-only (`false`) when active OIDC/SAML SSO or SCIM provisioning is detected, unless an administrator explicitly enables it. When a member edits their own name (`identity.account.profile.update`) or avatar (`identity.account.avatar.{set,remove}`, served via org-isolated `GET /workspace-api/identity/avatar/:userId`), the account records `nameCustomized` / `avatarCustomized` flags so subsequent IdP syncs preserve the member's edits; when locked by policy, both Track B and the Account panel show the field read-only as managed by the organization.
- **CSV bulk activation**: after pre-creating accounts via Admin › Directory › Bulk CSV import, administrators can batch-issue one-time activation credentials (`identity.account.activation.batch`, up to 500 members per batch, 1–720 hour lifetime, default 72 hours; managed via `identity.account.activation.{list,revoke}`). Each entry produces an unambiguous 8-character uppercase alphanumeric code (excluding `0`, `O`, `1`, `I`, `L`) and a 32-byte single-use link token (`#/activate/<token>`). Plaintext codes and links are returned once for distribution (copyable per row, exportable as a one-time distribution CSV, or mailed automatically when outbound mail is ready); the server persists only SHA-256 hashes. Issuance is restricted to active non-deployment-administrator members belonging exclusively to the caller's organization. Employees claim their account on the sign-in page via `#/activate/<token>` or email plus the 8-character code (`POST /workspace-api/account/activate/{lookup,complete}`), optionally confirming their existing directory `employeeId` (`requireEmployeeId`) in constant time. National ID card numbers or other sensitive government PII are never collected or stored. Registering a passkey or password atomically consumes the activation record and routes the member into Track B (`#/onboarding`).

### 2.3 The first day

**SET-020 P0 Shown by doing**
There is no tour of arrows. The agent's first message says in three lines what it does and offers three things to do now, each real work on the person's own things and none a demonstration: read a file they upload and say what matters in it, put this week into their calendar from what they tell it, draft the note that invites their team.

**SET-021 P1 A welcome mail that leads somewhere**
Where the workspace's own mail server is installed, a mail from the agent is in the new mailbox within a minute, in the person's language: who it is, the three things above, and links that open the workspace at the right place, a starting document, inviting a colleague, the phone. Without the mail module the same is the agent's first conversation.

**SET-022 P0 Inviting a partner**
Inviting someone takes an address or a link and one step. The invited person's first run is the short form: their name, meeting their own agent, and arriving where they were invited to, a document or a space, with the inviter there. When they arrive, the inviter's agent proposes a first thing to do together.

**SET-023 P1 A start that is real**
The agent puts a few things into its person's Drive, marked as samples and removed in one step: a short document on getting started, and the list of what is left to set up as a sheet whose rows are the steps of SET-003, kept true by the workspace, so that the first sheet a person opens is one that is alive.

**SET-024 P1 It works on its own, and shows it**
Where its person turned that on and a model serves it, the agent does one small and safe thing by itself within the first hour: a note of what it noticed, or a proposal such as a weekly meeting with the partner just invited. It appears as a proposal and in the activity list (WSA-012, WSA-013), which is how the person learns where those are and how to undo.

**SET-025 P1 Everyone who joins later**
Each new member gets the short form of SET-022 and the welcome of SET-020 or SET-021, with a line and skills the organization's administrators may add.

**SET-027 P1 Pages that look ahead**
The set-up pages and the first day have a look of their own, not the Google look the workspace has afterwards, since Google has no such pages; the agent's face is what carries over from the one to the other. Motion there means something: the moment a model answers, the still page comes alive and the agent's first words appear letter by letter; a step turns into the next instead of a page replacing a page; the page opened from the terminal's link continues from the terminal's last line. Animated component collections and the first runs of products known for them are references for the craft, never a source of code under terms the license rule refuses ([decision 0019](decisions/0019-licenses.md)). With reduced motion asked, everything is still and complete. The motion is loaded apart from the first script and stays smooth on a modest laptop, dropping effects before it drops frames.

**SET-026 P0 Honest without a model**
With no model configured, nothing speaks as an agent. The first day is the list, the samples and the invitation.

## 3. Non-functional requirements

| Id | Requirement |
| --- | --- |
| SET-050 | From the command to the workspace open, with one model connected, under ten minutes on a machine with only Node; the pages themselves under three, measured without the person's typing |
| SET-051 | The one-time link, keys and tokens are never shown again, logged or put into an address after their page (CFG-05) |
| SET-052 | Every page in the interface languages, keyboard and screen reader through, and usable on a phone |
| SET-053 | Closing the browser at any step loses nothing; opening Admin shows where to go on |

## 4. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| SUT-01 | On a machine with only Node, the command is run, Drive, Office, Copilot and Mail are chosen, and the printed link is opened | The pages show the administrator, models, the agent, features; a second use of the link is refused |
| SUT-02 | The same with only Drive and Office chosen | No step for models, the agent or mail; the workspace opens after the administrator's page |
| SUT-03 | A wrong key is entered, then a right one | The first is not kept and the reason is shown; with the second the agent's first words appear, and only then is the main model offered |
| SUT-04 | The administrator leaves at the models page and returns the next day | Admin lists the steps left, with what was entered kept; "Later" on speech leaves voice input absent and saying why |
| SUT-05 | The agent's introduction | Its face is there and moving; a name and a line are proposed; changing the name takes three exchanges; the controls beside the face change its shape, its color and the color of its eyes at once, draw at random and reset, and offer no upload; the face thinks while the agent's answer is awaited; "skip" keeps the defaults |
| SUT-12 | The pages with reduced motion asked, and on a modest laptop | Every step is complete and still; without it, the page comes alive when the model answers and steps turn into one another without a dropped frame being visible |
| SUT-06 | Features as proposed are confirmed | Only the ticked ones work, each with the model shown; the ones that run by themselves are off; each is in the audit |
| SUT-07 | In the set-up tab the administrator asks for groups "Sales" and "Support" and to invite five addresses | The agent proposes each change and waits; confirmed, the groups and invitations exist as if made in Admin, under the administrator's name |
| SUT-08 | With the mail server installed, the administrator finishes; then invites Bob | A welcome mail is in the mailbox within a minute and its links open the workspace at the places named; Bob's first run is the short form and he arrives in the shared document with the inviter there |
| SUT-09 | Proactive mode on, the first hour | One proposal from the agent, in the list of proposals and the activity; declining it leaves nothing behind |
| SUT-10 | No model | No agent speaks; the list, the samples and the invitation work |
| SUT-11 | A script runs the installer with a file and then each step as a capability | The same workspace as by hand, with no page opened |

## 5. Open

Each with the proposal the documents follow until answered.

- **Bringing things along.** Proposed later: the agent offers to import files, mail and calendars from where the person has them, through the connections of [decision 0055](decisions/0055-connections-to-outside-services.md).
- **What the agent learned while setting up.** Proposed: the company's size, country and what the person said they do become memory the person can see (WSA-004), used in the first daily report.
- **The phone.** Proposed: the last page shows a code to open the workspace on a phone.

## 6. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| SET-001 to SET-004 | ENV-05, AGF-001; N0 of the roadmap; [decision 0016](decisions/0016-heavy-work-optional-and-queued.md) |
| SET-010 | ID-01, ID-02; decision 0020; ACC-001 to ACC-004; the globalization requirements for language, region and time zone |
| SET-027 | Decision 0019; the first-script budget; [decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md) |
| SET-011, SET-013 | [design/models.md](design/models.md); decision 0054 |
| SET-012, SET-024 | WSA-001, WSA-006, WSA-010 to WSA-013 |
| SET-014 | ADM-01 to ADM-06, COP for context, AGF-001 |
| SET-021 | The requirements on Mail and [decision 0027](decisions/0027-mail-providers-and-stalwart.md) |
| SET-022, SET-025 | ID-02, the invitations of decision 0020 |
