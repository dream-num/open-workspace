# 0095 Protected parts of a document keep their grants in the one authorization service; the SDK keeps only which part is protected

Date: 2026-12-10. Status: accepted, by the owner's decision of that day; its design questions settled by the owner on 2026-12-11 (below); built by PP1. Amends [design/permissions.md](../design/permissions.md#7-where-it-is-enforced), section 7, "Protected parts". Applies [decision 0076](0076-roles-approvals-forms-learning-data.md) (one authorization model across every app).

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
3. The file's owner and managers change protections, on the page, over HTTP, on the command line, over MCP and in flows, each call authorized and audited, with declared events.
4. A copy of the file is refused to whoever does not pass every part, with the reason and a way to ask the part's author or a manager for access.
5. There is no "no one else can view".
6. Every editor in which the SDK offers protection is included. In the SDK 1.6.0, and unchanged in 1.7.0-alpha.1, these are Sheets, Docs, Slides, Bases and Boards; its PDF editor has none.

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
