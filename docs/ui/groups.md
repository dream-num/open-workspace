# Google Groups, as a reference

This application has groups in its directory ([modules/organization](../../modules/organization/README.md)): an administrator makes them in Admin › Directory › Groups, and they are used to share, to invite, to mention and to set rules for their members. It has no app where people open a group. Google has one, Groups, in the launcher. This page records what that app is for, so that the owner can decide whether anything of it is wanted. Nothing here is built or planned.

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

Groups as the directory has them: made and managed in Admin, with members and roles ([admin.md](admin.md#directory)), and used wherever people are chosen. For people a group shows as a card wherever it is named (PEO-009 of the [requirements on people and mentions](../requirements-people-and-mentions.md)), not as an app. None of the three things under "What it is for" exists here. A group's address, the conversations kept under it and the shared inbox would belong to mail ([modules/mail](../../modules/mail/README.md)); finding and joining groups to the directory people already see.
