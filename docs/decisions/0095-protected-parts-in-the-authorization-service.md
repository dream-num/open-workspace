# 0095 Protected parts of a document keep their grants in the one authorization service; the SDK keeps only which part is protected

Date: 2026-12-10. Status: accepted, by the owner's decision of that day; its design questions settled by the owner on 2026-12-11, and what was left open on 2026-12-12 (both below); built by PP1. Amends [design/permissions.md](../design/permissions.md#7-where-it-is-enforced), section 7, "Protected parts". Applies [decision 0076](0076-roles-approvals-forms-learning-data.md) (one authorization model across every app).

## Context

A protected part is a permission on something inside a document: a range or a sheet, a section, a slide. It narrows what an editor of the document may change. The permissions design left it to the Univer SDK: "They are stored and evaluated by the SDK; the workspace answers who the people are."

Since then decision 0076 put a rule into the repository guide: new subjects and resource roles join the one authorization service, and a module never keeps a permission model of its own. Grants kept inside the SDK are such a model. They would not be seen by "why can or cannot" or by the access review, would not follow groups, departments and organization roles as every other grant does, and would not end when a person leaves a group.

These are not the protected files of [decision 0044](0044-protected-files-in-approved-browsers.md), which open only in approved browsers. That protection is on a place or a file; this one is on a part inside a document.

## Decision

1. **The SDK keeps which part is protected**: the range, sheet, section, slide or element, as an object of the document, so that it moves with the content when rows are inserted or a slide is reordered.
2. **The grants live in the one authorization service.** Who may change a protected part is granted to people, groups, departments and organization roles there, like every other grant. `modules/office` registers the protected part as a resource under its file and keeps no list of people.
3. **A grant on a part is a narrowing under the file.** It limits what someone who may edit the document may change in that part, and never widens what the file allows: a viewer of the document gains nothing from a grant on a part, and someone who loses the file loses its parts.
4. **The SDK asks per object.** In the page its permission service asks the server for each protected object, and on the server the collaboration service asks before it accepts a change to one, each participant as themselves (DOC-05). The answer comes from the authorization service on every way in (AUTH-07).
5. **The people come from the directory.** The dialog that sets who may change a part uses the shared people picker (decision 0030), not a list of the SDK's own.
6. **The stage of a decision this serves** (decision 0084, section 5): `prepare`, since the parts of a sheet or a brief that others rely on are kept from change while the rest is worked on. Proposed with this record; the owner confirms it on its pull request.

## Settled on 2026-12-11

The owner answered the design questions of PP1 on [#1294](https://github.com/dream-num/open-workspace/issues/1294):

1. The layer is generic: the authorization service keeps parts of any resource and knows nothing of Office. How resources that exist today are decided does not change.
2. Only the file's owner passes a part's line without a grant. A manager of the file is limited until named.
3. The file's owner and managers change protections, and so does whoever made one (2026-12-12, below), on the page, over HTTP, on the command line, over MCP and in flows, each call authorized and audited, with declared events.
4. A copy of the file is refused to whoever does not pass every part, with the reason and a way to ask for access.
5. There is no "no one else can view".
6. Every editor in which the SDK offers protection is included. In the SDK 1.6.0, and unchanged in 1.7.0-alpha.1, these are Sheets, Docs, Slides, Bases and Boards; its PDF editor has none.

## Settled on 2026-12-12

The owner answered the questions PP1 had left open:

1. **Whoever sets a protection is the owner of that part.** They change it, remove it, name people on it, answer requests and make new ones, also by an undo and through every channel. The file's owner is limited by no protection. Only people who may edit the file set one, and somebody who loses edit access to the file loses the part's management with it. This replaces the reading of 2026-12-11 under which an editor who made a part did not manage it.
2. **A move is no copy.** Moving a file to another owner or to a shared drive is allowed whatever its parts, and the parts and their people go with it. Export, template, translation, forwarding, publishing and keeping a draft as a copy stay refused for whoever may not have the whole.
3. **Who is told of a request**: the one who set the protection and the file's owner. The file's other managers are not told, those who manage through a group included; they still may name the asker on the part. A file in a shared drive has no owner, so the drive's managers are told in the owner's place.

What follows from the first answer, settled with it:

- **A part whose maker left** the organization, or may no longer edit the file, is managed by the file's owner and managers, or the shared drive's. Requests go to the owner alone then. A maker who may edit the file again has the part again.
- **The file's other managers manage a part they did not make**, without passing it: they are limited by it until it names them. Google's documentation names only owners and editors and says nothing against it, so the answer of 2026-12-11 stands.
- **A copy's parts are whoever's made the copy**, in a shared drive too, whoever opens it first.
- **Protections a document held before its parts were kept** do not say who set them. They are the file's owner's, and in a shared drive nobody's but its managers' to manage.

Google's rule, which the owner named as the one to follow, from public documentation, not measured:

- Owners and editors of a spreadsheet both decide who may edit ranges and sheets; an editor cannot take an owner's permission away; viewers and commenters change nothing ([Protect, hide, and edit sheets](https://support.google.com/docs/answer/1218656?hl=en)). The same here.
- The spreadsheet's owner always edits protected ranges, and neither the owner nor the person running a script can be taken off a protection by it ([Apps Script, Protection](https://developers.google.com/apps-script/reference/spreadsheet/protection)). Here the owner always passes, and a part's maker stays on it while they may edit the file.
- Reading who a protection names takes edit permission on the protected range, and the reference's examples remove a protection once the person is found to have it (the same page). So an editor named on a range appears to be able to change and remove its protection. **Here they may not**: the owner's sentence gives the part to whoever set it, and where the two differ it wins. Someone a part names changes what it covers.
- What becomes of a protection whose maker has left is not documented.

## Alternatives refused

- **Grants stored and evaluated by the SDK**, as the design said. A second permission model beside the authorization service, against decision 0076; unseen by access review and by "why can or cannot"; and decided in the page for a change the server would then have to trust.
- **A table of grants of Office's own, outside the SDK.** The same second model, only stored elsewhere.
- **A protected part as a file of its own in Drive.** A part is not a file: it has no name, no place and no lifecycle of its own, and it would fill the catalog with things nobody opens.

## Consequences

- The roadmap gets the package PP1 ([roadmap](../roadmap.md#one-drive-and-one-set-of-people)), which changes `modules/authorization` and `modules/office`.
- [design/permissions.md](../design/permissions.md#7-where-it-is-enforced) says so in section 7.
- A protected part appears in "why can or cannot" and in the access review like any other grant.

## Open

Nothing here. What PP1 read into these answers is in [Office's design](../../modules/office/DESIGN.md#open) and [authorization's](../../modules/authorization/DESIGN.md#open).
