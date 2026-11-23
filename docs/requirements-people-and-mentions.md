# Open Workspace supplementary requirements: people and mentions

Version: 1.2
Date: 2026-11-23
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, front end and back end, identity and organizations, every module that names people, notifications, testing

Written in English from the owner's statement of 2026-11-21, which was in Chinese: typing @ to pick someone from the organization is needed in to-dos and in Chat alike, so the mention, with the card of the person it shows, is a capability shared across the workspace, its function and its interface together, as authorization and the people themselves already are. Every app reuses it instead of building its own. The choices are in [decision 0030](decisions/0030-people-and-mentions.md). Version 1.1 adds the owner's statement of 2026-11-23 on how the picker matches what is typed (PEO-003, PAT-10).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Shared capabilities

Some things every app needs and none should build: who someone is (identity and organizations), what they may do (authorization), and now how they are found, shown and named in content. The last is this supplement.

| Shared capability | Kept by | Every app uses |
| --- | --- | --- |
| Who someone is, and which organization they belong to | `modules/identity`, `modules/organization` | The principal in every call |
| What they may do | `modules/authorization` | The answer and the explanation |
| How people are found, shown and mentioned | `modules/organization` for the directory, the client core for the picker and the card, the core for the mention's model | The picker, the card, the mention |
| How they are told | Notifications (K3) | One notification per person, by their settings |

## 2. Requirements

**PEO-001 P0 One directory**
Every app finds people through one directory of the organization: members, groups, guests, and the members' Workspace Agents ([requirements-workspace-agent.md](requirements-workspace-agent.md)); later, contacts from the contacts module, marked as outside. It is searched by name, address and, for names in Chinese, Japanese and Korean, by their readings and initials, as the person's language sorts them (G5). Whom a person may find follows the organization's policy: a guest finds only the people of the conversations, documents and to-dos they share; a member finds the organization.

**PEO-002 P0 The person card**
Wherever a person is named, in a list, a message, a comment, a to-do or an invitation, hovering or focusing the name shows the same card: picture, name, how they want to be called, address, their groups, their local time, and from the calendar whether they are free, busy or out (free and busy only, COM-07); and actions: message, mail, meet, schedule, see files shared with me. An agent's card names its person. What the card shows follows the same policy as the directory, and an action not installed or not allowed is left out.

**PEO-009 P1 The group card**
A group has no app of its own for people: they meet groups where groups are used (owner's statement of 2026-11-23, after Google Groups was read, [ui/groups.md](ui/groups.md)). Wherever a group is named, in a picker, a mention, a share, an invitation or on a person's card, hovering or focusing the name shows one card: the group's name, its description, how many members it has, the members themselves where the organization lets the reader see them (the directory's policy, PEO-001), who administers it, and the actions the place allows: message its members, mail it, invite it. A member of a group nested in it is shown under that group. To someone who administers the group the card adds a link to its page in Admin; nobody changes a group from the card.

**PEO-003 P0 The @ picker**
Typing @ in any text that takes mentions opens one picker: people ranked by who is already in the conversation, document or to-do, then by recent work together, then the directory; groups, and "everyone" where the place allows it; the members' agents when the place accepts them. It is used from the keyboard, follows the composer's language and direction, and reads what assistive technology needs. The same component picks people where there is no text: the To of a mail, the guests of an event, the members of a space, the related members of a to-do.

Nobody types a whole name or address to be found (owner's statement of 2026-11-23, after Google Chat offered a newly created colleague only once the full address was typed, [ui/chat.md](ui/chat.md#with-a-second-person-measured-on-2026-11-23)). By the second character typed the picker narrows by the start of a person's name, of each word of it, and of their address before the @, and goes on narrowing with each character. A person can be found from the moment their account exists, whether or not they have signed in yet.

**PEO-004 P0 A mention is a reference**
A mention names a person, group or agent by id, with the place it was made: the resource and the anchor in it (a message, a comment, a line, a to-do). The text shown is drawn from the id when read, so a renamed person reads right everywhere. Text that only looks like a mention does nothing (CHAT-011, for every app).

**PEO-005 P0 A mention grants nothing**
Mentioning someone gives them no access (MOD-05). Where they cannot read what they are mentioned in, the author is told before sending and may share it there and then, under their own right to share, or send without; the mentioned person is told only that they were mentioned, without the content, until they may read it. Adding a related member to a to-do grants that to-do, and nothing it links to (CAL-007).

**PEO-006 P0 Told once**
A mention publishes an event of its module (`chat.mention.created`, `todos.mention.created`, `office.mention.created`), and the notifications module tells the person once, by their settings and in their language and time zone (K3, G7): the same mention seen in one app is not told again in another. The person sees their mentions across apps in one list (P1).

**PEO-007 P0 Every app reuses it**
Chat, to-dos, the comments of Docs, Sheets and Slides, Mail's recipients, Calendar's guests and Sites' forms use the shared picker, card and mention; a new module gets mentions by declaring where its text takes them, with no picker of its own. The editors use the Univer SDK's own points for mentions in comments where it has them, filled from the directory.

**PEO-008 P0 Programs and agents**
The directory and mentions are capabilities like any other (AGF-001): `organization.people.search` and `organization.people.get`, each under the caller's policy; a module's own capability makes a mention in its content. An agent mentions people as the person it acts for would, and its mention says it came from the agent.

## 3. Non-functional requirements

| Id | Requirement |
| --- | --- |
| PEO-050 | The picker shows its first people within 200 ms of typing in an organization of 50,000 members, proved by a load test |
| PEO-051 | The card's free and busy is read with the viewer's access to the calendar, never with more |
| PEO-052 | Every text of the picker and the card is a message; names sort and match by the viewer's language (G5) |

## 4. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| PAT-01 | In Chat and in a to-do, a person types @gr | The same picker opens in both, people in the conversation or to-do first, then recent ones, then the directory |
| PAT-02 | A guest types @ | Only the people they share a conversation, document or to-do with are offered |
| PAT-03 | Hovering a name in a message, a comment and a to-do | The same card, with the person's local time and free or busy, and the actions installed |
| PAT-04 | Ada mentions Bob in a document comment; Bob cannot read the document | Ada is told before sending and may share it; if she does not, Bob is told he was mentioned, without the text |
| PAT-05 | Bob is renamed Robert | Every mention of him reads Robert |
| PAT-06 | Text "@Bob" pasted from elsewhere, without picking | No mention, no notification |
| PAT-07 | Bob is mentioned in a chat thread and in a to-do, and opens the thread first | He is told once for each mention, and nothing again once read |
| PAT-08 | An outside program searches the directory over MCP as a guest | Only the people the guest may find |
| PAT-09 | A person with a Chinese name is searched by the name's full pinyin reading, then by its initial letter | The person is found both ways |
| PAT-10 | Wen's account was created a minute ago and Wen has not signed in; Ada types @we in a space Wen is not in | Wen is offered after the second character, by the start of the name or of the address; nobody has to type the whole address |
| PAT-11 | Ada hovers "Sales" in a share dialog, in a mention and on Bob's card; the organization then hides members from non-members; Grace administers Sales | The same card in all three, with the description, the count and the members; afterwards Ada, who is not in Sales, sees the count and no names; Grace's card has a link to the group's page in Admin, and nobody's card changes the group |

## 5. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| PEO-001, PEO-002, PEO-009 | ID-01 to ID-05, AUTH-13; the guests of decision 0020; COM-06, COM-07; group administrators (W16) |
| PEO-003, PEO-052 | G5, the shared interface components of the client core |
| PEO-004, PEO-005 | MOD-05, CHAT-011, AUTH-01 |
| PEO-006 | EVT-01, K3 |
| PEO-007, PEO-008 | AGF-001 to AGF-003; CAL-007; the comments of DOC |

## 6. Open

- **Mentioning a person's agent** in a conversation it is not in. Proposed: allowed where the place accepts agents; the agent answers only within its person's rules (WSA-030).
- **Departments and titles on the card.** No identity standard carries departments; proposed: groups, and a title from the directory when SCIM brings one (ID-06).
