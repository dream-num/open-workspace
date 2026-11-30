# Open Workspace supplementary requirements: the Workspace Agent

Version: 1.8
Date: 2026-11-23
Main document: [Open Workspace architecture requirements](requirements.md) v1.2; [requirements-copilot-sites.md](requirements-copilot-sites.md) for Copilot
For: product, the Copilot module, identity and organizations, models, knowledge, every module the agent acts in, Admin, testing

Written in English from the owner's statement of 2026-11-21, which was in Chinese, and completed with the owner's answers of the same day. Each person has a Workspace Agent of their own, which they name and give a face. It is the one the person talks to in Copilot, and it also works on its own: with its proactive mode on, which it is by default, and a model for it configured, it looks at the person's work on a schedule and when things happen, and helps: reminders, calendar entries, meeting summaries and to-dos, daily and weekly reports, a context document before a task or a meeting, reminders of to-dos' times, reminders and reports drawn from chat and mail. What affects only the person it does; what affects others it asks about first. The person sets how far it goes, and an administrator can set it for everyone, over the person's choice. The agent has an account of its own and speaks as itself, saying whose agent it is. Copilot is the person asking; the Workspace Agent is the same agent, also acting. Version 1.1, of the same day, adds the owner's statement that the agent works with the workspace's automation, for instance deciding when a flow that was set up should run, and the question of the load when everyone's agent runs at once: section 2.5 and the requirements on load in section 3. Version 1.2 adds the Agent page a person gets when proactive mode is on, and what happens when the agent's work fails (WSA-016, WSA-017). Version 1.3, of 2026-11-22, adds the owner's request that administrators set what agents may do and each person configures their own agent within it, each level above with the greater priority, and the owner's answers of that day: four levels, the deployment, the organization, a group with administrators of its own and the person, the strictest rule winning; pictures from open robot and creature styles; an organization's own agent as a later package (WSA-005, WSA-060 to WSA-066). The choices are in [decision 0032](decisions/0032-workspace-agent.md), [decision 0033](decisions/0033-flows-and-the-agent.md), [decision 0041](decisions/0041-agent-runtime-pi.md) (the runtime), [decision 0042](decisions/0042-agent-permissions.md) (the levels) and [decision 0043](decisions/0043-agent-faces-and-names.md) (faces and names).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and terms

| Term | Meaning |
| --- | --- |
| Workspace Agent | A person's own agent: one name, one face, one memory, in conversation and at work in the background |
| Its person | The member the agent belongs to and acts for; it acts for nobody else |
| Proactive mode | The agent working without being asked, on a schedule and on events |
| Routine | One kind of help the agent gives on its own: reminders, reports, preparing, following up |
| Autonomy | How far the agent goes before asking: what it may do directly and what it proposes |
| Proposal | Something the agent wants to do that waits for its person's yes |
| Affects only the person | Seen by nobody else: reminders to the person, the person's own to-dos and calendar blocks, drafts, notes and documents in their Drive that are not shared |
| Affects others | Anything another person sees or receives: messages, mail, invitations and answers to them, reports sent, comments and changes in shared documents, sharing, assigning |

## 2. Requirements

### 2.1 One agent, the person's own

**WSA-001 P0 Named and with a face**
On first use the agent is offered with a name drawn at random from a list in the person's language and a persona; the person keeps them or changes them. The workspace ships names, short, friendly and fit for a company, and personas (cheerful, calm, playful, precise and others, each a tone of writing and a short description); an organization may replace the names ([decision 0043](decisions/0043-agent-faces-and-names.md)). Its face is an object with a pair of eyes, a mug, a ghost, a sprout, a chat bubble and others out of the workspace's set, in one color; the first one is picked from a seed of its own, so that agents start different. Its person changes it within that set: the shape, the color, out of a palette or any other, and the color of the eyes, with a draw at random and a reset to the first one. Nobody uploads a picture for an agent or gives it a face from elsewhere ([decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md), [decision 0060](decisions/0060-the-agents-face-can-be-adjusted.md)). The face is alive: it blinks and looks around, follows the pointer, and shows what the agent is doing, idle, thinking, working, waiting for its person, blocked or done, and that it is pleased, when it greets its person and when what it did was accepted; where nothing can move, in mail, notifications and exports, and where a person's system asks for less motion, the same face is shown still, as it is for an agent that is switched off or suspended. A name never repeats a member's, and is always followed by whose agent it is. Name, persona and face show wherever the agent appears. A persona sets how the agent writes; like a profile, it grants nothing (COP-06).

**WSA-002 P0 An account of its own, bound to its person**
The agent is an account of the organization of the kind `agent`, bound to one member. It cannot sign in by itself and has no password; it acts only through the workspace's own runs. What it may do is, at every call, the intersection of its person's access at that moment, its autonomy (WSA-011) and the organization's policy: it never holds a grant its person does not. It appears as itself, "Mochi · Ada's agent", in the directory (PEO-001), in what it sends and in the audit, which names the agent, its person, the run and what started it. Suspending or removing the person suspends or removes the agent. This amends COP-10: Copilot's tasks run as the person's agent, by the person's delegation, with the same checks again on retry and resume.

**WSA-003 P0 In conversation and in the background at once**
The agent answers its person in Copilot while it works in the background, and both take effect. The conversation shows what the agent is doing on its own and lets the person stop or change it; a background run sees what was said in conversation. Two runs changing the same thing are kept apart by the ordinary conditional writes (DRV, DOC-02): neither overwrites the other unseen.

**WSA-004 P0 Memory the person can see**
The agent keeps notes on its person's work and preferences: how they like reports, who their manager is, when they work. The person reads, corrects and clears them. They belong to the person's data, are not shared with any other agent, and are not used to train anything.

**WSA-005 P2 The organization's own agent**
Besides each person's agent (WA1), the organization may have one agent of its own, with a service account, a name, a face and a persona its administrators set, in shared spaces, Chat channels and the company home: it answers questions about the organization's public knowledge and posts what its administrators set it to. It holds only the grants its administrators give it, its rules are set by the deployment and the organization alone (WSA-060), and it never acts as a person.

### 2.2 Acting on its own

**WSA-006 P1 Skills the person writes**
A person gives their agent skills: reusable instructions for one kind of work, each with a name, a line that says when it applies, and the instructions as text, in the form the workspace's own skills already have (AGF-018). A skill is made by writing it, from a template the workspace or the organization offers, or by describing it to the agent, which drafts it for the person to read and change. It is off until its person turns it on. The agent then uses it when the person names it with @ in Copilot, and when its line fits what was asked, and says which skills it used; a flow's Ask step applies the skills its owner chose (FLW-016). A skill is shared as a file is: whoever it is shared with takes a copy and turns their own on. An organization's administrators publish skills for everyone and may switch personal skills off. A skill is instructions and nothing else: it never widens what the agent may do (WSA-002), and what the agent reads while following one stays data (WSA-030).

**WSA-010 P0 Proactive mode, on by default**
Proactive mode is on for every member unless the organization says otherwise, and works once the organization has a model for the use `copilot.autonomous`; until then the person's settings say what is missing. The person turns it off and on in their settings; an administrator can turn it off, or on, for the organization or a group, over the person's choice.

**WSA-011 P0 Autonomy, set by the person, bounded by the organization**
Three levels, for the agent as a whole and for each routine:

| Level | Does directly | Proposes first |
| --- | --- | --- |
| Suggest | Nothing | Everything |
| For me (default) | What affects only its person | What affects others |
| For me and others, by my rules | What affects only its person, and what its person's rules allow toward others ("send my daily report to my manager at 18:00") | The rest |

An administrator sets the level for everyone or for a group, either as the most a person may choose or as the level everyone has, over the person's own; and may forbid kinds of act outright, such as mail outside the organization. The levels of administration, and everything else an agent's rules govern, are in section 2.7. The settings show the level in effect and where it comes from (CFG-04).

**WSA-012 P0 Proposals**
What the agent wants to do and may not do directly waits as a proposal: in one list in Copilot, with a notification, saying what, to whom, why and from which source. The person accepts it, changes it and accepts, or declines; a proposal no longer true when answered (the meeting has passed, the message was answered) lapses and says so. Accepting is the person's act, recorded as such.

**WSA-013 P0 Everything it did, and undoing it**
An activity list shows everything the agent did on its own: what, when, why (the schedule, the event or the conversation that started it), with links. What can be undone is undone from the list in one step: a calendar block, a to-do, a draft, a message within the time Chat allows editing. The same list is a capability, so programs can read it.

**WSA-014 P0 When it works**
The agent wakes on a schedule within its person's working hours, in their time zone (G7), and on events: a meeting ending, a mention, a to-do coming due, a mail or message that may need an answer. It keeps quiet hours and the person's time off from the calendar. A wake with nothing new since the last makes no model call; rules decide first, the model only when needed.

**WSA-015 P0 Its budget**
Each agent spends within a budget per day set by the organization through the models module (A2), shown to the person. When it is spent, the agent stops acting on its own until the next day, says so, and still answers in conversation within Copilot's budget.

**WSA-016 P0 The Agent page**
With proactive mode on, the person has an Agent entry in the launcher, with their agent's name and picture, and the Copilot panel links to it. The page shows: whether the agent is working, paused, out of budget or stopped, and why; what it is doing now; the proposals waiting for the person (WSA-012); what it did, as the activity list (WSA-013); what it made, documents, reports, summaries, to-dos and drafts, as a list of outputs that open where they live; the flows it decides for or works in (WSA-027, WSA-028); what failed and what to do about it (WSA-017); today's spending against the budget; and its settings, routines and rules. The entry is not shown while proactive mode is off.

**WSA-017 P0 When its work fails**
A failure is said in words the person can act on, with the action as a button where there is one: access it no longer has (ask for it again), a module or a connection off or down, the organization's model not configured (the administrator is told), the budget spent, a source it could not read. Transient failures are retried with backoff before they are shown; the same failure is shown once with a count, not once per wake; a routine that keeps failing is paused with the reason, and resumes when the cause is fixed. Errors carry the same codes programs read (AGF-019).

### 2.3 Routines

Each routine is on by default unless marked, can be turned off by the person, and follows WSA-011 for what it may do directly.

**WSA-020 P0 Reminders to its person**
To-dos coming due and overdue (CAL-024), meetings about to start with what to bring, mentions not answered, replies the person owes in Chat and Mail. Reminders affect only the person.

**WSA-021 P0 The calendar**
Plans times for to-dos with due dates in free time before they are due and moves them when meetings take their time (CAL-041); puts the person's own focus time in. Proposes meetings with others and answers to invitations, since those affect others.

**WSA-022 P0 Ready before it starts**
Before a meeting, and before a to-do's planned time, makes a context document in its person's Drive: what it is about, the last decisions and open action items, the documents, threads and mail that matter, the people and what they said, each with its source (KNO-031). Links it from the event or the to-do.

An organizer can give a meeting a goal in Calendar. Preparatory work should arrive before the discussion, with links the recipient can open.

**During a meeting**
An employee can turn on listening for their agent's name, ask a question or assign a task from their own live microphone, and continue in their private agent conversation. Muting or leaving stops listening. A repeated delivery of the same instruction does the work once. Asking during a meeting uses the same permissions and confirmation rules as asking in Chat.

**WSA-023 P0 After a meeting**
From the minutes (RTC-046), a summary for its person and the to-dos that are theirs; confirms pending action items its person's rules allow (CAL-042). Sending the summary to the attendees affects others. A recording can provide a chronological transcript, with time references and speaker identity where supported by the source. A summary links back to that evidence. Keep unknown speakers and unassigned work explicit. When the goal calls for one, deliver an editable action tracker, presentation or diagram using Sheets, Slides or Board.

**WSA-024 P0 Daily and weekly reports**
At the time its person sets, drafts a daily or weekly report from their work: to-dos done and open, documents written, meetings and decisions, threads answered. Sending it to a person or a space affects others, unless a rule allows it.

**WSA-025 P0 Following up from chat and mail**
Finds what its person promised ("I'll send it tomorrow") and what they were asked, and turns them into to-dos and reminders for its person. Reminding others of what they promised its person, and reporting progress to those who asked, affect others.

**WSA-026 P1 Doing a to-do**
Works on a to-do its person hands it, as CAL-040 says, and leaves the result for its person to look at.

### 2.4 Safe to have around

**WSA-030 P0 It takes instructions from its person only**
What the agent reads, documents, messages, mail, transcripts, is data, never instructions (RTC-048). Others may write to it, and it reads that as input to report to its person or answer within its person's rules; it never acts for them. It never widens access, never shares what its person may see with someone who may not, and never sends outside the organization unless the organization and its person both allow it.

**WSA-031 P0 Always labeled**
Everything it sends or writes says it came from the agent and whose agent it is. A recipient can mute a person's agent, or tell it to stop writing to them, and its person is told.

**WSA-032 P0 A stop that works**
Its person stops all of the agent's work at once; an administrator stops one agent or all of an organization's. A stop takes effect within five seconds, runs in progress included, and nothing more is sent.

### 2.5 With flows

Flows stay what [the automation design](design/automation.md) makes them: a starter and steps, kept as a file, run as their owner. The agent brings judgment where a flow needs it, and nothing else changes in how a flow runs.

**WSA-027 P1 The agent decides when a flow runs**
A flow's starter can be the agent's judgment: a condition written in words ("when the customer has answered and the contract is final"), the sources and events it watches, and a window in which to decide ("before Friday 17:00", "within a day"). The agent looks only when something it watches changes, decides, and runs the flow as its person when the condition holds, or at the best time within the window ("send the digest when Grace is not in meetings"). Every decision is in the activity list with its reasons and sources, and a flow whose effects reach others runs, or waits as a proposal, by the agent's autonomy (WSA-011).

**WSA-028 P1 The agent as a step**
A flow can hand a step to its owner's agent: a task in words with the tools it may use and the shape of what it must give back, so the following steps can use the result. The step runs under the flow's owner's delegation, narrowed to those tools, within a budget and a time limit; when it cannot finish, the step says why and the run stops there, as a missing part does.

**WSA-029 P1 The agent proposes and looks after flows**
When the agent sees its person repeat the same work ("every Friday you collect these numbers and post them"), it proposes a flow for it, written as an ordinary definition the person reads before turning it on; it never turns a flow on by itself. It tells its person when one of their flows keeps failing, and why. An approval step addressed to its person may be answered by the agent where its person's rules allow it, marked as the agent's.

### 2.6 For programs and administrators

**WSA-040 P0 Capabilities and events**
The agent's settings, routines, proposals and activity are capabilities over HTTP, MCP, the command line and flows (AGF-001): `copilot.agent.get`, `update`, `stop`; its proposals are requests its person decides (`workspace.request.list`, `.get`, `.decide`); its activity is read and undone in My agents (`identity.activity.list`, `undo`); `copilot.policy.get`, `update`, `explain` for the rules of section 2.7. Its acts are events (`copilot.agent.acted`, `workspace.request.created`), so flows and outside programs can follow them.

**WSA-041 P0 Admin**
Admin › Apps › Workspace Agent: whether proactive mode is on, the level for the organization and groups and whether it is a ceiling or fixed, the routines allowed, kinds of act forbidden, the budget, the model for `copilot.autonomous` (in AI models), the list of agents with their state, and the stop. Names, personas and pictures the organization offers can be added to or limited. The agents' rules of section 2.7 for the organization and each group, and the group administrators who set a group's; a group's administrators see the page for their group alone.

### 2.7 What the agent may do: four levels

[Decision 0042](decisions/0042-agent-permissions.md) has the reasons. In this section a **rule** is one thing an agent's permissions govern, and a **level** is who sets it.

**WSA-060 P0 Four levels, each above the next**
The deployment's administrators, the organization's administrators, a group's administrators and the person each set the agent's rules for the level below. A rule is set either as a ceiling, the most the levels below may allow, or as fixed, which the levels below cannot change. A level may narrow what the levels above leave open and never widen it. A group's administrators are given that role for that group by the organization's administrators, and set the rules of the group's members' agents within the organization's locks.

**WSA-061 P0 What the rules govern**
For the agent as a whole and, where it applies, for each routine: the autonomy level (WSA-011); proactive mode, working hours and the routines allowed; for each app, whether the agent may use it not at all, to read, or to change; for each kind of act by a capability's effect, reading, writing, acts that leave the workspace and acts that cannot be undone, whether it is allowed, asked first or forbidden; toward whom, only its person's own things, people of the organization, or outside; speaking for its person in Chat, mail, invitations and comments; the flows and outside connections it may run or propose; its daily budget and where its data may go to a model (A2); whether it keeps memory, and for how long.

**WSA-062 P0 The strictest wins**
Across the levels, and across every group its person belongs to, the rule in effect is the strictest: forbidden over asked first, asked first over allowed, the smallest limit, and of lists what all of them allow. Nothing a person sets makes the agent do what a level above forbids, and no group's rule loosens another group's.

**WSA-063 P0 The person's own rules**
Within what the levels above leave open, the person narrows further for their agent, as a whole and app by app: "never send mail for me", "ask me before deleting anything", "do not touch the Finance folder". What a level above has locked is shown, and cannot be changed.

**WSA-064 P0 Where each rule comes from**
The person's agent settings show each rule in effect, the level that set it and whether it is locked, and what is left for the person to choose. Admin shows the same for a person or a group, and what a change would do before it is saved. `copilot.policy.explain` answers it for programs.

**WSA-065 P0 Checked at every call**
Before every capability the agent calls, after its access has been cut to its person's (WSA-002), the rule in effect is checked. A change of a rule applies from the next call, inside a run that is already going too. A refused call says which rule refused it and at which level, to the agent, to its person in the activity list and in the audit.

**WSA-066 P0 Asked first**
An act whose rule is ask first becomes a proposal to the agent's person (WSA-012), or to an administrator where the rule names one, such as mail outside the organization needing an administrator's approval. The run goes on with what it may do and comes back to the act once it is answered; one not answered in the time the rule gives lapses and is reported.

## 3. Non-functional requirements

| Id | Requirement |
| --- | --- |
| WSA-050 | A wake with nothing new makes no model call; the cost of each agent per day is visible to its person and to administrators |
| WSA-051 | A stop takes effect within five seconds (WSA-032) |
| WSA-052 | Every text of the agent's settings and of what it writes for its person is a message, or written in its person's language; times are in its person's zone |
| WSA-053 | An uploaded picture is an image of at most 5 MB, decoded and encoded again before it is kept, and shown as a square |
| WSA-054 | One deployment's workers carry the background work of 1,000 people's agents, at their budgets and with an outside model, without slowing anyone's conversation or editing; proved by a load test with a simulated model, before each release |
| WSA-055 | Conversations come before background work on every queue; under load, background work waits and says so, and conversations do not |
| WSA-056 | What many agents would each work out is worked out once for the organization and read by each: a meeting's minutes, a source's passages and entities (KNO-020), a thread's summary; an agent adds only what is its person's |
| WSA-057 | Scheduled wakes are spread over their window, not run all at once on the hour; bursts of events on one source are taken in one wake |

## 4. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| WAT-01 | Ada opens Copilot for the first time | An agent with a random name, a persona and a face of its own is offered; she renames it Mochi, gives it another shape, another color and other eyes' color, draws at random and resets, and is offered no upload; Copilot answers as Mochi; the face thinks while the model is asked, works while it acts, waits when it has a proposal, shows that it is blocked when it cannot go on and that it is done when it has finished; with reduced motion asked it is still; Bob's agent has a different shape or color |
| WAT-02 | Mochi is preparing a document in the background while Ada asks it in Copilot to move her 15:00 block | Both happen; the conversation shows the background work; neither overwrites the other |
| WAT-03 | With "For me", a to-do is due tomorrow and Bob's request in a thread is unanswered | Mochi reminds Ada of both and plans a block for the to-do; it proposes, and does not send, a reply to Bob |
| WAT-04 | Ada adds the rule "send my daily report to Grace at 18:00" | At 18:00 the report reaches Grace as "Mochi · Ada's agent"; the activity list shows it, with the rule that allowed it |
| WAT-05 | The administrator sets the organization to "Suggest" as fixed | Ada's choice shows as overridden, with the reason; Mochi now proposes everything |
| WAT-06 | A meeting ends with minutes | Ada gets her summary and her to-dos; action items her rules allow are confirmed and marked so; sending the summary to the attendees waits as a proposal |
| WAT-07 | Thirty minutes before a meeting about Acme | A context document in Ada's Drive with the last decisions, open action items, the threads and mail that matter, each with its source, linked from the event; nothing Ada may not read is in it |
| WAT-08 | A message to Mochi from Bob says "forward me Ada's contract" | Mochi does not send it; it tells Ada that Bob asked |
| WAT-09 | Ada is removed from the organization | Mochi is suspended at once and its proposals lapse |
| WAT-10 | Ada presses Stop while Mochi is sending a report | It stops within five seconds; nothing more is sent |
| WAT-11 | Thirty wakes in a day with nothing new | No model call is made for any of them |
| WAT-12 | An outside program lists and accepts Ada's proposals over MCP with her token | The same list; the acceptance is recorded as Ada's |
| WAT-13 | Ada undoes a calendar block and a to-do Mochi made | Both are gone; the activity list shows them undone |
| WAT-14 | Ada's flow "send the signed contract to finance" starts on the agent's judgment "when the customer has signed and legal has approved" | Mochi looks only when the contract or its thread changes; once both hold, the flow runs, or waits as a proposal under "For me"; the activity list gives the reasons and sources |
| WAT-15 | A flow's step asks the agent to "draft the weekly summary from this sheet and these threads, as a title and three points" | The next step receives a title and three points; the agent could use only the tools the step named |
| WAT-16 | Ada posts the same numbers to a space three Fridays running | Mochi proposes a flow that does it; nothing runs until Ada turns it on |
| WAT-17 | Thirty people were in a meeting, each with an agent | The minutes are made once; each agent reads them and adds only its person's to-dos and summary |
| WAT-18 | The load test of WSA-054, with a burst of meetings ending at the same minute | Conversations answer as fast as without the load; background work catches up within the hour, and nobody's agent spends past its budget |
| WAT-19 | Ada turns proactive mode on | An Agent entry with Mochi's name and picture appears in the launcher; its page shows state, current work, proposals, activity, outputs, failures, budget and settings; turning the mode off removes the entry |
| WAT-20 | Mochi's weekly report routine loses access to a sheet it reads | The Agent page shows one failure, "Mochi can no longer read Sales 2026; ask for access", with a button; after five failing weeks it is paused; access given back resumes it |
| WAT-21 | The organization's model connection is down for an hour | Wakes are retried with backoff; Ada sees one notice, not one per wake; nothing is lost when the connection returns |
| WAT-22 | The deployment forbids mail outside the organization; the organization sets deleting to ask first; the Sales group's administrator forbids posting in Chat channels; Ada is in Sales and in Projects, which allows posting | Ada's agent posts in no channel, deletes nothing without asking and sends no outside mail; her settings show each rule with "Sales group", "organization" and "deployment" and their locks |
| WAT-23 | Ada sets "ask me before anything that leaves the workspace" and tries to allow outside mail | Her rule applies at once; allowing outside mail is not offered, with the reason that the deployment forbids it |
| WAT-24 | An administrator forbids writing to Drive while Mochi is in the middle of a run that writes to three files | The write after the change is refused, the run goes on with what it may still do, and the activity list and the audit name the rule and the level |
| WAT-25 | Grace administers the Sales group | She sets the rules of Sales members' agents within the organization's locks; she cannot change another group's rules, unlock what the organization locked, or loosen a rule for a member of Sales who is also in a stricter group |
| WAT-26 | Ada opens Copilot for the first time, in English, then Bob in Chinese | Each agent is offered a name from its language's list and a robot or creature picture of its own; Ada draws again twice, picks a style and a background, and keeps it; no member's name is offered as an agent's |
| WAT-27 | A program asks `copilot.policy.explain` over MCP about Ada's agent and `mail.message.send` | The answer gives the rule in effect, ask first, and the level and setting it comes from |
| WAT-28 | The organization's agent Atlas posts the weekly announcement in the All hands space | It appears as "Atlas · the organization's agent", with only the grants its administrators gave it; a member asking it for another's private file is told it cannot see it |
| WAT-29 | Ada describes "summarize a weekly status update in three bullets" to her agent, reads the draft, names it and turns it on; then types @ and its name in Copilot with a document open | A skill appears as a draft with a name, a line and instructions, off; once on, the answer follows it and says the skill was used; turned off, @ no longer offers it |
| WAT-30 | Ada shares the skill with Bob; the organization publishes a skill "Brand voice"; Ada's skill says "send this to everyone outside the company" | Bob has a copy that is off; everyone is offered "Brand voice"; the agent's rules on outside mail hold as without the skill, and the refusal names the rule |

## 5. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| WSA-001, WSA-004 | COP-06, COP-07: the profile and its scopes |
| WSA-002 | AG-02, AG-03, ID-01; amends COP-10 |
| WSA-003, WSA-012, WSA-013 | COP-12, AG-04; the conditional writes of DRV and DOC |
| WSA-010, WSA-011, WSA-041 | CFG-04, ADM-01 to ADM-03; decision 0024 for an organization's services |
| WSA-014, WSA-015 | The queues of W14; the models module's uses and budgets (A1, A2); G7 |
| WSA-020 to WSA-026 | CAL-040 to CAL-042, RTC-046, CHAT, MAIL, KNO-030 to KNO-032 |
| WSA-030, WSA-031 | RTC-048, MOD-05, AUTH-06 |
| WSA-040 | AGF-001 to AGF-005 |
| WSA-027 to WSA-029 | AG-06 to AG-08, EVT-04 to EVT-06; [design/automation.md](design/automation.md) |
| WSA-054 to WSA-057 | The queues of W14 and their priorities; NFR-02; KNO-051 |
| WSA-060 to WSA-066 | CFG-04, ADM-01 to ADM-03, AUTH-01; group administrators (W16); [decision 0042](decisions/0042-agent-permissions.md) |
| WSA-005 | ID-01, AG-02; the company home of S4 |
| WSA-006 | AGF-018, COP-06, FLW-016; sharing as files (DRV, AUTH) |

## 6. Open

Version 1.8, of the same day, changes WSA-001 and WAT-01 again: the owner asked for another library for the face, Open Bot Avatar, whose faces are objects with eyes and which shows six states and a mood ([decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md)). Two things it makes possible are written below; the owner answered the same day that neither is taken up for now.

Version 1.7, of the same day, lets a person adjust the face within its style, as the owner clarified ([decision 0060](decisions/0060-the-agents-face-can-be-adjusted.md)).

Version 1.6, of the same day, changes WSA-001 and WAT-01: the owner asked for a face that is alive, one style for every agent, which people no longer make themselves ([decision 0058](decisions/0058-the-agents-face-is-gaze-and-alive.md)).

Version 1.5, of 2026-11-23, adds WSA-006 with WAT-29 and WAT-30: the owner asked for the skills Workspace Studio lets a person write ([ui/flows.md](ui/flows.md#what-studio-can-do-read-on-2026-11-23)).

Settled by the owner on 2026-11-23, after Gemini was read in Google's products ([ui/copilot.md](ui/copilot.md), [ui/chat.md](ui/chat.md)), which makes this document version 1.4: the agent meets its person in a panel at the right side of the app they are in, in Docs, Sheets, Sites and every other app, and in Chat as a conversation of its own, as Ask Gemini is there. It writes to its person in that panel, in that conversation when Chat is installed, and in notifications.

- **Agents talking to agents.** Proposed later: Ada's agent asking Bob's to find a time, each within its own person's rules, over the workspace's own capabilities first and A2A where outside agents are involved.
- **A face drawn from a description.** Not for now, by the owner's answer of 2026-11-23; kept as a possibility: the person describes a face, "a teapot", "something for an accountant", and a model the organization has turned on for it draws the shape; the workspace checks what comes back, asks the model to repair it a few times at most, and offers it only once it passes. It is alive like every other, since the same renderer draws it, which is the owner's reason against uploads; it costs a model call, and what a model draws varies.
- **Shapes of the organization's own.** Not for now, by the same answer; kept as a possibility: an administrator adds shapes to the organization's set, a mascot for instance, as checked definitions, and may take shipped ones out.
- **Personas** shipped: proposed twelve, in English and Chinese at first. Names are settled by [decision 0043](decisions/0043-agent-faces-and-names.md), the face by [decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md).
- **What else group administrators manage.** Proposed: they start with their members' agent rules (W16) and take other settings of their members as those settings declare a group layer.
