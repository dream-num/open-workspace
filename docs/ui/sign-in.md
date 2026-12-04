# The sign-in page, compared with Google's

The page a workspace with accounts shows to someone it does not know yet ([SignIn.tsx](../../platform/client-core/src/SignIn.tsx), styles under `.sign-in` in [shell.css](../../interfaces/google/skin/shell.css)). It follows Google's sign-in pages: the account chooser and the password step.

Read from accounts.google.com on 2026-11-20 in a window 1440×747 CSS pixels, light theme. The steps of K7 (address, passkey, second step, recovery, links) follow the measures of the password step below and were not read from Google again. Nothing was typed and nothing was changed; the names and addresses on the page are not recorded. This application's column comes from its stylesheet and was not measured side by side in a browser.

| Part | Google | This application |
| --- | --- | --- |
| Page | `#f0f4f9`, the card centered | The same |
| Card | 1040×420, white, radius 28px, 36px padding, two columns | 1040px wide, at least 384px high, radius 28px, 36px padding, two columns 48px apart |
| Mark | The Google mark, 48px, at +36, +36 | The product icon, 48px, in the same place |
| Heading | "Choose an account", or "Welcome" on the password step, in 36px/44px/400 `#1f1f1f`, its box 107px below the card's top | "Sign in" in 36px/44px/400, 24px below the mark: 108px below the card's top. Below it "to continue to Open Workspace" in 16px/24px |
| Right column | The accounts as rows 492×68 from +528, radius 16px, padding 12px 16px: name in 16px/24px/500, address in 14px/20px `#444746`, a line between rows; then "Use another account" | One button per way of signing in: 40px high, radius 20px, 14px/20px/500, outlined in `#747775` with `#0b57d0` text; the first filled `#0b57d0`. There are no accounts to choose from, so the buttons stand where Google's rows are |
| Password step | An account chip 32px high, radius 16px, border `#747775`, 14px/20px/500; an outlined field 456×52, radius 4px, 16px/24px, padding 12px 14px; "Show password"; "Try another way" as a text button and "Next" filled `#0b57d0`, 90×40, radius 20px, 14px/20px/500 | With accounts of the workspace's own (K7): "Welcome", the account chip as Google's, an outlined field 52px high with radius 4px, 16px/24px and padding 12px 14px, "Show password", "Try another way" and "Forgot password?" as text buttons 14px/20px/500 in `--ow-color-primary`, and "Next" filled at the end of the row. Taken from the measures in this row; not compared side by side |
| Address step | "Sign in", an outlined "Email or phone" field, "Forgot email?", "Create account" and "Next" | "Sign in" and the same field, "Email", with "Sign in with a passkey" as a text button and "Next" filled. No "Create account": accounts come from invitations. The address is not sent to the server, so the page does not say whether an account has it. The company's provider, when there is one, follows outlined |
| Passkey and other ways | "Use your passkey" offered first after the address when the account has one, "Try another way" to the password | "Use your passkey" filled and "Enter your password" outlined after the address, for every address alike |
| Second step | "2-Step Verification", "Enter code" in the same field, "Next" | The same, with backup codes accepted in the same field |
| Account recovery | "Account recovery" and the steps Google chooses | "Account recovery": a link by mail where the workspace sends mail, otherwise the words to ask an administrator |
| A link (K7) | Not there | The same card: "Join {organization}" or "Set up your account" for an invitation or set-up link, with "Your name", a passkey first and "Use a password instead"; "Get back into your account" for a recovery link, then Signing in and security; "This link doesn't work" for one used, withdrawn or ended |
| Error | Not seen | Above the buttons in `--ow-color-error` with a 16px icon |
| Under the card | The language menu in 12px/16px at +16 on the left; Help, Privacy and Terms as text buttons 48px high, radius 8px, padding 8px 12px, 12px/16px, on the right | The language switch in 12px/16px, radius 8px, padding 8px 16px. No Help, Privacy or Terms: a deployment has none of its own yet |
| Narrow window | Not measured | One column, no card radius, 24px padding |
| Signed in, in no organization | Not there: a Google account always has its organization | The same card ([NoOrganization.tsx](../../platform/client-core/src/NoOrganization.tsx)): "You're not in an organization yet" as the heading, the account as Google's password step shows it, a chip 32px high with radius 16px, an outline and 14px/20px/500; on the right the invitations waiting, each with Decline and Join, and Sign out ([decision 0020](../decisions/0020-organizations.md)) |

## A step the organization requires (BP18)

When the organization a session works in requires a second step or a security key the session did not give, the page shows one step on the same card as signing in ([SignInOwed.tsx](../../platform/client-core/src/SignInOwed.tsx)), with the account's chip, after Google's "Your organization requires 2-Step Verification" step: "Turn on 2-Step Verification" with "Add a passkey" and "Use an authenticator app", the setup key with its code, then the backup codes and Continue; "Add a security key" with the note that a synced passkey does not count; the code of a second step the account already has; or, where the account has a stronger way in than the session used, "Sign in again". When the organization's password policy asks for a new password, the same card shows "Change your password" with the current password, a new one and "Show password", or the new one alone after a recovery link, after Google's "Change password for your account" step at sign-in. "Sign out" is on each. It uses the sign-in card's own fields and buttons and adds no class. Not compared on screen with Google's step, which needs a managed account to see.

## An app asking for access

The resource consent page (AP1 step 2, AGP-030 and AGP-032) follows the [Google OAuth Playground selection screen](https://github.com/dream-num/open-workspace/blob/screens/batch-18/ap1/google-consent-select-access.jpg). The Google measurements below come from the light-theme capture taken on 2026-11-26 at 1440 CSS pixels wide. The application values come from [Consent.tsx](../../platform/client-core/src/Consent.tsx) and its [skin](../../interfaces/google/skin/shell.css).

| Part | Google reference | Open Workspace |
| --- | --- | --- |
| Frame | Light page, white card, a small mark and sign-in label above a divider. Card width, padding and radius were not measured on the consent screen | The existing sign-in card supplies the 1040px width, 36px padding and 28px radius measured on the account chooser above. The workspace product mark identifies the page |
| Title and account | Title in 400 44px/52px, `#1f1f1f`; a small avatar and the account address below | The app's name in the title at the measured size, line height and weight. The account chip and “Use another account” follow the sign-in card |
| Organization | The Google account belongs to one organization | The account column shows the chosen organization. A member of several can select another. The page fetches that organization's offer and clears the previous selection |
| Permission column | 460px wide; body text in 400 14px/20px. Tinted notice above “Select what {app} can access”, with the app name in the link color | At 1440px the two columns are 460px each with 48px between them. For item requests, the notice explains selection, the person's own permissions and revocation. Requests for scopes alone list the scopes |
| Selection | “Select all” at the start. Each 81px row has an icon, a sentence, “See access details” below, a checkbox at the end and a 1px divider. Boxes start empty | Same arrangement, with 81px as a minimum so long names, details and durations can expand. All boxes share the sign-in control. The Google skin uses its 18px home-preferences size, a 2px outline, 3px radius and 16px Material check or minus. Selected boxes use the primary and on-primary colors. Keyboard focus uses a 2px ring with a 2px offset. Checkbox size was not measured on the consent capture. A mention's first consent (AP6) is the exception to empty boxes: its items are what the author chose by mentioning the app in that thread with those files, so they start ticked, each with its offered duration, for the author to untick (AGP-023, AGP-083). The translated action uses regular 14px/20px text and the resource placeholder uses medium weight (500). Details identify the acts, resource, audience and confirmation rule |
| Duration | No duration control measured | Each checked row shows the server's default and offers only its permitted durations. The administrators' 30-day limit in the capture allows four choices (once, 1 day, 7 days and 30 days). In browsers with a customizable native picker, the open list uses the surface and outline tokens and 32px minimum option height |
| A request for scopes alone | Not measured: Google lists the scopes and shows no item for the whole of them | Under the list of scopes, one row of the selection above, 81px at least, with the same icon column and the checkbox at the end: “Let {app} do everything the permissions above cover, on everything you can reach in {organization}”, a second line in the variant text color that says how wide it is and that it can be unticked, and the duration while it is ticked. It starts ticked, the only box of an app's own request that does (requirements-agent-permissions.md, section 13, item 1). The scopes' last divider is the row's top line. The button reads “Allow everything these permissions cover for 30 days”, or “Connect with no access” once unticked. Not compared with Google on the screen |
| Trusting a terminal (K1) | Not measured: Google's device sign-in has no such choice | For a device sign-in alone, under what the program asks for: one row of the selection above, the computer icon, “Trust this terminal”, a second line in the variant text color that says what it changes and that what is forbidden stays forbidden, and while ticked “For” with 1 hour, 8 hours, 1 day or 7 days up to the organization's longest, its default first. It starts empty (section 11, items 23 and 24). It reuses the wide item's row and duration measures; no new rule was added to the skin. Not compared with Google on the screen |
| Trust and actions | “Make sure you trust {app}”, then Cancel and Continue. Button dimensions were not measured on this screen | The trust note and sign-in buttons, at least 40px high with 20px radius and 14px/20px medium text. The approval names one selected action and duration or counts the selected items. It is disabled until a row is checked |
| Phone | No phone capture supplied | At 390×844 the account column precedes the selection column. Controls and long labels wrap within the existing 24px page padding |

The device and sign-in flows keep the sign-in card's measures.

| Part | Google | This application |
| --- | --- | --- |
| A device's code | "Enter the code displayed on your device" in a field | "Enter the code shown on your device" in an outlined field 56px high, then "Next"; afterwards the same question, and "You're signed in" once allowed |
| Refused | The app is blocked by the administrator: a message instead of the permissions | The organization's reason in `--ow-color-error`, and only "Cancel" |
| A tool that signs the person in (K8) | "Sign in to {app}" with the account chip, "Choose an account" before it, and what Google will share with the app: name, email address, language preference and profile picture; Continue | "Sign in to {app}", the account chip, "Use another account", the organization the app was added by, which cannot be changed, "Open Workspace will share with {app}:" and a row per detail the administrators allowed (who you are, name and picture, email address, groups), then "Cancel" and "Allow". Allowed once, the page says "Signing you in to {app}…" and asks nothing. A tool that wants a newer sign-in: "{app} asks you to sign in again", Cancel and Next, which signs out and comes back. Not compared side by side |
| A tool signing the person out (K8) | Not seen: Google signs out of its own account chooser | "Sign out of Open Workspace?", the account chip, a 12px/16px note that only this browser's session ends, "Stay signed in" as a text button and "Sign out" filled ([EndSession.tsx](../../platform/client-core/src/EndSession.tsx)). Shown only when the tool's request did not carry an ID token the workspace issued for the person |

## Reviewing a workspace request

The inbox groups decisions by the current person. Waiting requests, the person's own asks and their most recent approvals or declines each use the same list layout. Calendar reviews show the event, calendar, current and proposed times, time zone and guests in the existing preview. All-day dates show the last included day.

After signing in, the link from a notification opens the proposed action and the controls for the current reviewer. The review follows the content-first arrangement in Google's [Drive file access review](https://workspaceupdates.googleblog.com/2023/06/respond-to-access-requests-for-google-workspace-files-efficiently.html) and its [Drive activity list](https://workspaceupdates.googleblog.com/2023/10/new-view-in-google-drive-shows-recent-activity.html). The dimensions below belong to Open Workspace.

| At 1440 × 900 | At 390 × 844 |
| --- | --- |
| A 784 px reading column with a 36 px title. The requester and status sit above the preview. | A 358 px column with 16 px side margins and a 26 px title. Names, recipient addresses, and actions wrap. |
| The preview has 28 px side padding. Mail shows its envelope and full text. A file shows its name, the requester's message and the link available to the reviewer. | The same content has 18 px side padding. The decision follows it in reading order. |
| One filled action states what approval does. The rule, reviewer and expiry are in **Approval details**. Declining takes one click, with an optional reason. | Controls are at least 44 px high for the two decisions. Returning to all requests is a text link above the title. |

An email from a connected app goes through the same review as an email from an agent. When an older request has lost its full draft, the page explains how to request a fresh copy and keeps approval disabled. The reviewer can still decline.

The [file access scenario](../../tests/requests.spec.ts) captures the list and review at both widths. The [mail scenario](../../tests/meeting-report-delivery.spec.ts) captures a pending send, exercises To, Cc and Bcc and checks the old reviewer's page after reassignment. The [organization identity scenario](../../tests/organization-request-identity.spec.ts) captures the configured agent on a calendar request.

## My agents

The account menu opens My agents ([AgentsPage.tsx](../../modules/identity/client/AgentsPage.tsx), AGP-040 to AGP-042), where Google's account page has "Your connections to third-party apps & services". It replaces the menu's dialog "Apps with access to your account": the apps a person connected are listed there with every other agent of theirs, and "Remove access" is "Disconnect".

**Not measured.** The batch that built it had no browser and no access to Google's products. The page reuses the account pages' column of cards, whose measures are recorded under [Connect an AI assistant](README.md#connect-an-ai-assistant) (card 688 px at 1440 × 900 and 358 px at 390 × 844, row padding 16 × 24 px, 1 px border, radius 8 px, heading 28/36 px), and the interface pack's tokens for everything else. A reviewer with a browser compares it with Google's page and records what differs here.

| Part | My agents | From |
| --- | --- | --- |
| Head | The title 28/36 px centered and a lead 16/24 px, as the account pages | Connect an AI assistant |
| Tabs | Permissions and Activity, 48 px high, 14/20 px medium, a 3 px underline in the primary color for the selected one; at 600 px and below they share the width | Admin › AI models' tabs |
| An agent | A card: the icon, the name 22/28 px, "Your Workspace Agent" or "Connected app" with its organization, and a state chip (Active, Paused, Suspended) 12/16 px with radius 8 px | The account pages' card |
| A permission | A row 16 × 24 px: what it allows in 14/20 px medium, then toward whom, who granted it, when it ends and when it was last used in the variant color; "Narrow" and "Take back" as text buttons, which stack under the text on a phone | AGP-041 |
| A trusted terminal | On an app's card, under its scopes: "Trusted until {date and time}" 14/20 px medium, what that means in the variant color, and "Stop trusting" as a secondary button | Section 11, item 23; the pause button's measures |
| Appointments | A card, shown only where the person has one, before the rules: a row per appointment in force, "Hosts {the meeting}" or "Manages {the space}" 14/20 px medium, who appointed it and when it ends in the variant color, then a line each for what it does without asking, asks first and never does; "Revoke" as a text button, stacking under the text on a phone. Ended ones are folded under "{n} appointments ended", with why | AGH-005, AGP-041; the permission row's measures |
| Rules | A card of rows: the rule, its value and who set it, and a lock with "Locked by your organization" where a level above fixed it | Decision 0042, item 5 |
| A task | A row with one or two sentences ("Today at 10:32, OpenClaw did this for you: Edit Quote A. It is done.") and a state chip; opened, who started it, who did it, for whom, from where and the task's id, then its steps | AGP-042 |
| A step | What it was, its state chip (Done, Waiting, Refused, Failed, Decided, Undone), why it was refused, the capability, the operation and the grant in a monospace 13/20 px, "Open" where the result lives and "Undo" where its capability declares one; otherwise that it stands as done | AGP-042, AGP-044 |

| What differs | Why |
| --- | --- |
| One page for the person's own agent and for outside apps | Google lists third-party connections apart from Gemini's activity; the requirements ask for one place (AGP-040) |
| Each permission on its own, with Narrow and Take back | Grants are bound to an act on a resource and taken back one at a time (AGP-021); Google removes a connection whole |
| Ids of the task, the operation and the grant on the page | So that a person and an administrator speak of the same record (AGP-044) |
| In a workspace without accounts the page shows the person's own agent alone, with a note | Nothing signs in there, so no app is told apart from the person |
| An agent's appointments to a meeting or a space, with their lists | Google has no agent appointed to a place; the requirements ask that the appointment show in My agents with when it ends (AGH-005) |


### Invited account welcome

The welcome after account creation uses the same measured sign-in card and the same primary button. It names the member and the organization. When Copilot has a configured model, the card also shows the agent's existing 64 px portrait and name. SUT-08 opens the production page at desktop width and at 390 × 844, checks that **Enter workspace** remains in view, and attaches both screens. This first-day page is specific to Open Workspace (SET-027).

A configured organization welcome line appears as plain text below the name. The optional published skills use a labeled list with a name and description. Admin › Apps › Skills provides a named checkbox per published skill. The [production browser check](../../tests/first-day-partner.spec.ts) sets one and verifies the member sees it once after joining.
