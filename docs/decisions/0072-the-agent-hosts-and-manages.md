# 0072 The host's own agent hosts a meeting as a participant the server holds, hears the room once the host turns that on, and answers a space on its own only in managed mode

Date: 2026-12-04. Status: accepted, by the owner's statement and answers of that day ([requirements-agent-host.md](../requirements-agent-host.md), section 10). Items 5 and 8, and in item 6 whose agent manages a space, rest on the lead's readings of those answers and hold until the owner confirms them (the same document, section 11). Extends [decision 0032](0032-workspace-agent.md) (the Workspace Agent), [decision 0042](0042-agent-permissions.md) (the levels of its rules), [decision 0069](0069-agent-delegation-and-confirmations.md) (grants and confirmations) and [decision 0015](0015-calls-meetings-and-minutes.md) (calls and the media service); replaces none.

## Context

The owner asked for the workspace's agent to host a meeting for its host, sharing files, explaining by voice, answering questions and interacting, and to help manage a group in Chat: answering members, organizing to-dos, summarizing and arranging meetings. The agent's role was to be as strong as possible.

What existed stopped short of a shared place. In a meeting a person's agent heard only that person's own microphone and answered in their private chat. In Chat the organization's agent answered in private about shared files and posted announcements after approval. An agent acted only for its person and asked before anything that affects others (WSA-011, WSA-030). Calls had no participant that was not a person's device, and the media service had one controlled exit, to the recorder.

Four things had to be chosen: whose agent takes the role, how the people in a call come to be heard by it, what lets an agent write in a space unasked, and where an agent in a call runs.

## Decision

1. **The host's own agent hosts.** A meeting's host appoints their own Workspace Agent for that one meeting. It acts for the host, with the host's access cut by the levels' rules, and with no other person's.
2. **An appointment is a grant bound to one meeting or one space.** It is limited in time, revoked at once, shown wherever the agent appears and recorded like every grant of decision 0069. It adds a role in a place and no access to files. It is made, changed and revoked only by a person in person: never by an agent, nor by an app acting for its person.
3. **The host turns hearing on, and everyone is shown it.** Every participant's audio is transcribed for the hosting agent only once the host turned it on, and for as long as it is on every client shows that the agent is listening. No participant is asked for consent.
4. **Once appointed, the agent is the host.** It speaks without being named and hosts by the meeting's goal. Without asking it mutes, admits by the host's rule, speaks, presents, posts in-call messages and does what else among the host's controls takes nothing from anyone that they cannot take back at once.
5. **Three acts ask the host first** (the lead's reading). Removing a person, ending the call for everyone and starting a recording ask the host by default, and the host may set each otherwise.
6. **In Chat, managed mode is the switch.** A space's agent acts only when mentioned, until a manager turns managed mode on for that space; then it also answers and does its duties on its own. The agent is the own agent of the manager who appoints it, or the organization's agent where the organization gives it the space (the lead's reading). Acts that affect others stay proposals to the managers unless the space's rules for managed mode set them to be done.
7. **The agent is a participant the server holds.** It joins through the media service as a participant of the kind agent, with an endpoint a worker holds: its speech enters the call and the call's audio reaches the speech engine through controlled entries and exits like the recorder's. It stays when the host's tab closes. Its tile is its face, drawn by each client; it publishes no video.
8. **In public, the agent uses only what everyone present may read** (the lead's reading for guests). Each source is checked against every person present when the answer is given. Outside guests change nothing else: the agent works as usual with them present.
9. **One agent speaks.** A call has one hosting agent and a space one managing agent. Other people's agents listen for their own person only.

## Alternatives

- **The organization's agent as the host.** It would need grants of its own on every file a meeting touches and a person to answer for what it says in each meeting. The host's own agent already has the host's access and the host's rules, and the host is there to stop it. The organization's agent stays available for spaces the organization gives it.
- **A meeting bot of its own, apart from anyone's agent.** A third identity to name, govern and audit, with no memory of the host's work and no standing rules. Decision 0032 gave every person one agent for this reason.
- **Asking each participant before they are heard.** It is the careful way, and it makes a hosting agent useless in practice: one participant who does not answer leaves a hole in the transcript, and the agent would answer and decide from part of the room. The owner chose the host's act with a notice to everyone, which is how Google Meet's assistant and its notes are shown. An organization can still forbid hearing, or forbid it with guests present.
- **Always answering in a space once appointed.** Simpler, and a new agent would write into every thread of a space whose members did not expect it. Two modes let a manager start with mentions and turn managed mode on when the space wants it.
- **Any act once managed mode is on.** The strongest reading of the owner's statement. Removing members or messages and changing a space's settings or guests cannot be taken back by the people they hit, so they stay with the managers; the requirements leave this to the owner (section 11, i).
- **The agent in the host's browser tab.** Nothing new on the server: the page would play the agent's speech into the host's microphone track and transcribe what the host's device receives. The agent would vanish with the tab, its speech would be the host's track, so that barge-in and its "AI" mark could not be told from the host, and speakers could not be known from separate tracks.
- **A headless browser that joins as a guest.** The way of many outside meeting bots. It is heavy (decision 0016 keeps browsers out of the main install), slow to start, and gets the room as mixed audio, which loses who spoke.
- **A generated video of the agent.** A model's video costs far more than its speech and adds latency for no information. The face of decision 0061 already shows what the agent is doing.

## Consequences

- RTC gains the participant kind agent and its endpoint, a listening state of a call shown to every client, and a co-host role bound to one call. The media service gains a controlled entry for the agent's audio and an exit to a streaming speech engine, both by allowlist as the recorder's exit is.
- The models module gains uses for hearing a call, for speaking into it, for hosting and for managing a space, each in an AI feature that is off until an administrator turns it on (decision 0054).
- Live captions come out of the same stream and work without an agent. RTC section 8.3 left them for a scope of their own; this is it.
- Meet gains polls, a questions queue, reactions, breakout rooms, quizzes, and in-call controls for a presented deck, each for people and programs first. Chat gains pins, join requests, a space's task board, polls, surveys, thread resolution and the agent's settings.
- Authorization is asked a new question, whether everyone present may read a source, at every public answer.
- WSA-030 keeps holding: an appointed agent still takes instructions only from its appointer and a space's managers. WSA-011's "asks first for what affects others" is narrowed inside the one meeting or space of an appointment, by the acts the appointment names.
- A hosting agent takes one participant place of a call, and the speech service must carry a stream per track; where it cannot, hearing is refused when it is turned on.
- Twenty-seven packages, MA1 to MA11, CA1 to CA8 and AX1 to AX8, are in the [roadmap](../roadmap.md#the-agent-as-host-and-manager).
