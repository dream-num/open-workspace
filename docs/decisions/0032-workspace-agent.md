# 0032 The Workspace Agent: one agent per person in the Copilot module, with an account of its own, proactive by default, bounded by levels the organization can override

Date: 2026-11-21. Status: accepted, by the owner's statement and answers of that day; the names in code are proposed.

## Context

The owner asked for an agent of each person's own that they name and give a face, which works on its own when its proactive mode is on, and is the same agent the person talks to in Copilot ([requirements-workspace-agent.md](../requirements-workspace-agent.md)). The owner answered that it is one persona whose background work and conversations both take effect at once; that proactive mode is on by default; that it acts directly on what affects only its person and asks about what affects others, its person setting how far, and an administrator able to set it for everyone over the person's choice; that it has an account; and that it speaks as itself, saying whose agent it is. Until now Copilot's design said an agent gets no account of its own, and COP-10 that no separate account is made for it. What was not settled:

- which module the agent belongs to;
- what kind of identity it has, and how its access relates to its person's;
- how far it goes on its own, and who decides;
- how it runs, and what keeps its cost down.

## Decision

1. **In the Copilot module.** Copilot already owns the profile, the agent runtime behind `AgentProvider`, sessions, runs and tasks. The Workspace Agent is Copilot's agent given a name, a persona, a picture, a memory and a proactive mode; the Copilot panel is where its person talks to it. No new module is made.
2. **An account of the kind `agent`, bound to one member.** Identity gets a principal kind `agent`, made with the member's first use and removed with them. It cannot sign in and holds no credential of its own; runs act as it, for its person. Its access is computed at each call as the intersection of its person's current access, its autonomy and the organization's policy, so it can never hold a grant its person does not; the audit names both. It is in the directory (decision 0030) as "name · person's agent". This supersedes the design's "no account of its own" and amends COP-10.
3. **Three levels, the organization above the person.** Suggest, For me (the default) and For me and others by my rules, for the agent and for each routine. An organization sets a level for everyone or a group, as a ceiling or as fixed, and may forbid kinds of act; the configuration service's narrowing and locks carry it (CFG-04), and the settings show where the level in effect comes from.
4. **Proactive by default, cheap when idle.** Proactive mode is on for every member unless the organization turns it off, and works once a model is set for `copilot.autonomous`. Runs are tasks on the queues (W14), woken by a schedule in working hours and by events; each wake reads what changed since its last cursor, decides by rules first, and calls the model only when something new needs judgment. Each agent has a daily budget through the models module.
5. **Conversation and background at once.** A person's conversation and the agent's background runs are separate runs of the same agent, sharing memory and the activity list; what they change goes through the ordinary conditional writes.
6. **Content is data.** The agent takes instructions only from its person and the organization's profile; what it reads, and what others write to it, never instructs it.

## Consequences

- The roadmap gets packages WA1 to WA3: the agent's identity and face with the levels; proactive runs with proposals, activity, undo, budget and stop; the routines, which need to-dos (L2), minutes (R7), Chat (M1), Mail (E2) and knowledge (KG1). L4 becomes the agent doing and managing to-dos, after WA2.
- `modules/identity` gets the principal kind `agent`, and the authorization service the intersection with the person, each in a commit of its own.
- The models module gets the use `copilot.autonomous`.
- The Copilot supplement's COP-10 gets a version note, and the Copilot design's section on running says how the agent's account works.
