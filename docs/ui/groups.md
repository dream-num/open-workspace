# Google Groups, as a reference

The Groups app and [Admin directory](admin.md#directory) share one [organization directory](../../modules/organization/README.md). The measurements below describe the Google reference.

Read on 2026-11-23 in the owner's Business Plus test organization ([references.md](references.md), rule 7), in a window 1770×1033 CSS pixels, on the group made earlier for measuring. Nothing was posted and no setting was saved.

## What it is for

A group in Google Groups is an address that reaches its members, with the conversations kept where the members can read them later. The app gives people three things:

1. **A shared address.** Mail to the group's address goes to every member, each of whom chooses how: each email, a digest, an abridged summary, or none. The conversations stay in the group, by subject, to read and search like a forum.
2. **A shared inbox**, once "Collaborative Inbox" is turned on for a group, for a team that answers one address: by Google's description its conversations can then be assigned to a member and marked as done, and the group can have shared labels. It was not turned on for this reading, so its screens are not recorded.
3. **Membership people handle themselves.** People find the organization's groups, join or ask to join, leave, and see who is in a group; a group's managers add and remove people and decide who may post.

## The app

| Part | Google Groups |
| --- | --- |
| Shell | The product bar with a search field that has a scope select in front ("My groups", inside a group "Conversations" or "Members"); a column with "Create group" as a white pill with a shadow (173×48, radius 24px), then My groups, Recent groups, All groups, Favorite groups and Starred conversations. The current entry is 700 14px/20px `#1967d2` on a pale blue pill |
| My groups | The count beside the title and a pager. A table headed in 700 14px/20px `#444444`: a checkbox, Groups, Join date, Subscription. Rows 44px: a round picture, the name 500 14px/22px `#202124` over the address in 12.8px, the date, the subscription as a select (Each email, Digest, Abridged, No email), and four icons: Group settings, Add members, Leave group, Favorite group. Selected rows offer "Edit subscriptions" |
| Inside a group | "Create group" becomes "New conversation". The header has a star, the name and the member count. The column gains the group's own section: Conversations (Approved, Pending), People (Members, Pending members, Banned users), About, My membership settings, Group settings |
| Conversations | Empty: an illustration, "No conversations yet" and a link to start one. "New conversation" opens a compose window at the bottom right like Gmail's: a dark title bar, From, Cc, the subject, the message with a formatting bar, "Post message", attach, insert image and discard |
| Members | "Add members" and an export icon. Columns: Member, Email/ID, Role (Owner, Manager, Member), Join date, Subscription, Posting (Allowed, Not allowed, Moderated, which overrides the group's policy for that person) |
| About | The address, when the reader joined, "Leave group", "Contact owners and managers", the language, and who can see the group, view members, view conversations, post and join |

## What a group's managers set

"Group settings" is one long page in sections, with "Save changes" and "Cancel" in a bar at the bottom.

| Section | Settings |
| --- | --- |
| General | Name, address, description, a welcome message with formatting; Collaborative Inbox or no additional features; shared labels; who can see the group; who can join (invited only, anyone in the organization, or anyone in the organization may ask); external members; who can change the group's details, view conversations, post and view members. An administrator's limits show as a note on the setting they lock |
| Member moderation | Who can manage members; custom roles and who may change them |
| Member privacy | How new members are identified (display name, organization profile, or either); who can contact the owners; who can see members' addresses |
| Posting policies | Posting by email and on the web; conversation history; who can reply privately, attach files, moderate content, moderate metadata and post as the group; the default sender (the author or the group); moderation (none, non-members, everyone); restrictions on new members; what happens to spam; whether rejected senders are told |
| Email options | A subject prefix; the standard footer or a custom one; the language of system messages; automatic replies to members and non-members inside and outside the organization; where replies go (all members, managers, owners, the author, the sender's choice, or another address); threads by subject |
| Delete group | Permanent, with a warning |

## What this application has today

The Groups app lets people find and join collaboration groups, set subscriptions, read conversations and triage a collaborative inbox. Admin separates membership maintained by a department and assignments used for policy. A workspace without departments needs no additional tree.

For GRP-001 to GRP-012, the list uses the interface pack's checkbox, including its mixed state, and marks selected rows. The three creation steps show progress. On narrow screens a view selector replaces the side navigation. In the workspace build at 1440 px wide, a two-line row with a subscription selector measures 49 px in Google and 53 px in Slack. Both use a 44 px column header. At 320 px wide the view selector row measures 40 px in Google and 36 px in Slack. These are workspace measurements. The Google reference above covers desktop only.

### Group discovery and settings

The toolbar shows the number of matches and the current range above 50 results. Selection applies to groups on the current page that can receive email. A bulk subscription change shows how many groups were updated. If an update fails, the unfinished groups stay selected for another attempt. Search and filters can be cleared together from an empty result.

The creation steps and Settings share controls for membership, posting and archive access. Settings shows email delivery separately and sends only the fields that changed. Cancel restores the saved values. In Admin, an incomplete visual rule disables preview and save until all conditions are complete. See the [Groups workspace scenarios](../../tests/groups-workspace.spec.ts).

### Group avatars

Group lists, headers and preview cards share the group picture. By default the collage uses up to nine distinct people from the reader's directory card, including visible members of nested groups. An empty or private roster uses the group icon. Only groups in view request their cards.

The creation form and group settings accept PNG, JPEG and WebP images up to 5 MB. The editor centers the crop and previews the 96 × 96 px thumbnail before saving. Managers can restore the member collage. Cancel discards the preview. [Group pictures](../../modules/organization/DESIGN.md#group-pictures) describes the storage and programmatic controls.

### Collaborative inbox

The conversation list shows the author, assignee, message count and an icon with a status label. The selected thread groups status, assignment and notes below the subject. Managers can search for an assignee by name or email. Managers and the assignee can change status and edit a resolution note. The note editor opens on demand. A manager can preview pending topics in Moderation and review pending replies in the thread.

Google uses a bordered reading pane and a left-aligned send action. Slack uses compact message headers, a shaded reply header and a green send action on the right. Both use the interface pack's filter chips. The assignee search supports the arrow keys, Enter to select and Escape to close. Both reply areas support emoji and Ctrl+Enter or ⌘+Enter to send. Each thread keeps its own draft while the tab stays open. Closing a new conversation with unsent text asks for confirmation. At 740 px of available width or less, the thread replaces the list. Going back returns focus to the conversation that opened it.

The following heights are from Open Workspace in Chrome at 1360 × 840 CSS pixels. The browser tests also compare adjacent controls after an assignee picture loads.

| Control | Google pack | Slack pack |
| --- | ---: | ---: |
| Roster and inbox filters | 32 px | 30 px |
| Status, assignee and note actions | 32 px | 28 px |
| Send and emoji actions | 40 px | 36 px |

### People in Groups

For GRP-002, GRP-008 and PEO-002, Groups and Admin use one roster for direct and expanded membership. Search matches names and addresses in the current view. Switching between the two views preserves the query. Expanded membership shows how each person belongs. Removing a member or leaving a group asks for confirmation.

The group icon opens the shared group card (PEO-009) while the group name links to its page. The same card opens from the source label in expanded membership. Only members the directory allows the viewer to see appear in the card.

These are Open Workspace measurements in Chrome. At 1440 × 900 in the Google pack, a direct member has a 32 px picture, a 10 px gap before the name and a 36 px removal control. At 700 px of roster width or less the email, role and actions stack within the record. The group section selector replaces the horizontal tabs at 740 px of content width or less. At 320 × 844 the [shared person card](README.md#people) fits inside the viewport. Hover, focus or click on either the picture or the name to open it. Person photos load in batches. The full profile loads on interaction.

The same trigger identifies invitees, applicants, discussion and moderation authors, inbox assignees, dynamic group matches and people affected by a Chat sync. External mail senders have no workspace profile. See the [Groups browser scenarios](../../tests/groups-business.spec.ts) and the [dynamic group preview](../../tests/bp57-dynamic-access.spec.ts).

### Access review

In Admin, Access review shows a person's effective role, sources and a disclosure for the operations the app supports. Selecting a resource opens the same calculation across active members. A grant to a group remains visible in the subject view even when another rule prevents access. Public links appear separately, without credentials. The review stage uses the pack's tabs, avatar shape and surface colors. The resource type opens the technical identifier when the resource has a name. Allowed and blocked actions expand across the whole table, side by side when two 320 px columns fit, with the reason alongside each restriction. The action list uses 5 px vertical padding per row. At 760 px and below the table stacks into records with 5 px by 12 px cell padding. Both interface packs use the same results. Slack also offers Admin in More to authorized users who want it in their rail.

## Optional Chat spaces

The third creation step defaults to no Chat link. A request to create or link a space opens the review in Settings after the group exists. Opening the link picker requires an explicit choice of space. A missing or empty list never selects a room for the manager. The same panel is available in Admin for collaboration groups. Department spaces remain in Departments. Policy groups have no link action. This is an Open Workspace extension to the reference above.

Use the interface pack's control heights, checkbox, native single-choice picker, icons, typography and semantic colors. In the 1440 × 960 view, the space header uses a 40 px icon tile with a 20 px symbol. The panel has 16 px vertical and 18 px inline padding, a one-pixel outline and four impact counts. Below 540 px of available content the fields stack and the counts wrap into two columns. The Google pack uses pill actions and Slack uses small corners. The same source labels appear in Chat's People panel and member dialog. Review removals by name and check the acknowledgement before confirming. A stale preview requires a fresh review.
