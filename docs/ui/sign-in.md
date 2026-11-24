# The sign-in page, compared with Google's

The page a workspace with accounts shows to someone it does not know yet ([SignIn.tsx](../../platform/client-core/src/SignIn.tsx), styles under `.sign-in` in [styles.css](../../platform/client-core/src/styles.css)). It follows Google's sign-in pages: the account chooser and the password step.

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

When an app or a program asks for access to the account (K1), the same card asks the person ([Consent.tsx](../../platform/client-core/src/Consent.tsx), styles under `.consent` in [styles.css](../../platform/client-core/src/styles.css)), after Google's consent screen. It was not measured side by side with Google's.

| Part | Google | This application |
| --- | --- | --- |
| Left column | The mark, "Sign in to {app}" or "{app} wants to access your Google Account", and the account chip, which opens the account chooser | The product icon, "{app} wants to access your Open Workspace account", "In {organization}", the account chip as above, and under it "Use another account" as a text button 32px high, radius 16px, 14px/20px/500 in `--ow-color-primary`, which signs out and comes back to the same question (K6, AGF-030) |
| The organization | Not there: a Google account has one organization | At the top of the right column: "Organization" 14px/20px/500 over a select 40px high, radius 4px, with a 1px outline, listing the person's organizations; with one organization its name stands there instead. Under it, 12px/16px, that the app will work in that organization only. Choosing another asks the server again, since what an app may be given differs between organizations. Not compared with a Google page: none has this choice |
| Right column | What the app will be able to do, one row per permission with its icon, a line between rows; a note to make sure one trusts the app | The same rows, 14px/20px with a 20px icon in `--ow-color-primary` and lines in `#e0e3e7`; the note in 12px/16px |
| Buttons | "Cancel" as a text button and "Allow" or "Continue" filled, at the bottom right | "Cancel" as a text button and "Allow" filled `#0b57d0`, 40px high, radius 20px, 14px/20px/500, at the bottom right |
| A device's code | "Enter the code displayed on your device" in a field | "Enter the code shown on your device" in an outlined field 56px high, then "Next"; afterwards the same question, and "You're signed in" once allowed |
| Refused | The app is blocked by the administrator: a message instead of the permissions | The organization's reason in `--ow-color-error`, and only "Cancel" |

The account menu lists the apps with access to the account ("Apps with access to your account", [AppsWithAccess.tsx](../../platform/client-core/src/AppsWithAccess.tsx)), as Google's account page lists third-party apps: each app, what it may do, when access was given and last used, and "Remove access". Google keeps that list on its account page rather than in the menu; there is no account page here yet.
