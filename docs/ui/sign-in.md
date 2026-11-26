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

## An app asking for access

The resource consent page (AP1 step 2, AGP-030 and AGP-032) follows the [Google OAuth Playground selection screen](https://github.com/dream-num/open-workspace/blob/screens/batch-18/ap1/google-consent-select-access.jpg). The Google measurements below come from the light-theme capture taken on 2026-11-26 at 1440 CSS pixels wide. The application values come from [Consent.tsx](../../platform/client-core/src/Consent.tsx) and its [skin](../../interfaces/google/skin/shell.css).

| Part | Google reference | Open Workspace |
| --- | --- | --- |
| Frame | Light page, white card, a small mark and sign-in label above a divider. Card width, padding and radius were not measured on the consent screen | The existing sign-in card supplies the 1040px width, 36px padding and 28px radius measured on the account chooser above. The workspace product mark identifies the page |
| Title and account | Title in 400 44px/52px, `#1f1f1f`; a small avatar and the account address below | The app's name in the title at the measured size, line height and weight. The account chip and “Use another account” follow the sign-in card |
| Organization | The Google account belongs to one organization | The account column shows the chosen organization. A member of several can select another. The page fetches that organization's offer and clears the previous selection |
| Permission column | 460px wide; body text in 400 14px/20px. Tinted notice above “Select what {app} can access”, with the app name in the link color | At 1440px the two columns are 460px each with 48px between them. For item requests, the notice explains selection, the person's own permissions and revocation. Requests for scopes alone list the scopes |
| Selection | “Select all” at the start. Each 81px row has an icon, a sentence, “See access details” below, a checkbox at the end and a 1px divider. Boxes start empty | Same arrangement, with 81px as a minimum so long names, details and durations can expand. The native checkbox follows the existing sign-in checkbox; its size was not measured on this screen. Details identify the acts, resource, audience and confirmation rule |
| Duration | No duration control measured | Each checked row shows the server's default and offers only its permitted durations |
| Trust and actions | “Make sure you trust {app}”, then Cancel and Continue. Button dimensions were not measured on this screen | The trust note and sign-in buttons, at least 40px high with 20px radius and 14px/20px medium text. The approval names one selected action and duration or counts the selected items. It is disabled until a row is checked |
| Phone | No phone capture supplied | At 390×844 the account column precedes the selection column. Controls and long labels wrap within the existing 24px page padding |

The device and sign-in flows keep the sign-in card's measures.

| Part | Google | This application |
| --- | --- | --- |
| A device's code | "Enter the code displayed on your device" in a field | "Enter the code shown on your device" in an outlined field 56px high, then "Next"; afterwards the same question, and "You're signed in" once allowed |
| Refused | The app is blocked by the administrator: a message instead of the permissions | The organization's reason in `--ow-color-error`, and only "Cancel" |
| A tool that signs the person in (K8) | "Sign in to {app}" with the account chip, "Choose an account" before it, and what Google will share with the app: name, email address, language preference and profile picture; Continue | "Sign in to {app}", the account chip, "Use another account", the organization the app was added by, which cannot be changed, "Open Workspace will share with {app}:" and a row per detail the administrators allowed (who you are, name and picture, email address, groups), then "Cancel" and "Allow". Allowed once, the page says "Signing you in to {app}…" and asks nothing. A tool that wants a newer sign-in: "{app} asks you to sign in again", Cancel and Next, which signs out and comes back. Not compared side by side |
| A tool signing the person out (K8) | Not seen: Google signs out of its own account chooser | "Sign out of Open Workspace?", the account chip, a 12px/16px note that only this browser's session ends, "Stay signed in" as a text button and "Sign out" filled ([EndSession.tsx](../../platform/client-core/src/EndSession.tsx)). Shown only when the tool's request did not carry an ID token the workspace issued for the person |

The account menu lists the apps with access to the account ("Apps with access to your account", [AppsWithAccess.tsx](../../platform/client-core/src/AppsWithAccess.tsx)), as Google's account page lists third-party apps: each app, what it may do, when access was given and last used, and "Remove access". Google keeps that list on its account page rather than in the menu; there is no account page here yet.
