# Contacts, compared with Google Contacts

The [Contacts app](../../modules/contacts/README.md) follows the Google Contacts measurements below.

Read from Google Contacts on 2026-11-20 in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account and none of its content is recorded here.

## The list

| Part | Google Contacts |
| --- | --- |
| Page | `#f8fafd`; the top bar is white |
| Top bar | 64px high. Main menu 48px at x=12; the logo and the product name from x=64. Search field 722×48 at x=286, radius 28px, `#f0f4f9` |
| Create contact | At (12, 80), 170×56, radius 16px, `#c2e7ff` |
| Navigation | Entries 260×44 at x=12, radius 22px, 14px/20px/500, one every 44px: Contacts, Frequent, Other contacts; then Merge and fix, Import, Trash; then "Labels" with a 40px round create button |
| Title | "Contacts" in 24px/32px/400 `#444746` at x=312, the count after it in 14px/500 |
| Columns | Headings in 14px/20px/500 `#444746`: Name (from x=304, padding 10px), Email, Phone number, Job title & company, Labels |
| Group | A heading row 36px high in 12px/16px/500 `#444746` |
| Rows | 56px high, a 36px round picture at x=316, the name and the other cells in 14px/20px `#1f1f1f` |
| Right column | Suggestions as cards from x=2160, 344px wide, a heading in 16px/24px/500 and text in 14px/20px `#444746` |

## Measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) at 1868×1097 CSS pixels. Two test contacts with the same name and `example.com` addresses were created and merged; nothing else in the account is recorded.

| Part | Google Contacts |
| --- | --- |
| Empty list | An illustration, "No contacts yet", and "Create contact" and "Import contacts" as text buttons with icons. "Create contact ▾" in the column opens Create a contact and Create multiple contacts |
| New contact | In the white panel (radius 24px): back at the top left, a star and "Save" (a grey pill until something is typed) at the top right. A 162px round picture with a 40px `#0b57d0` + at its corner, and beside it "Choose a picture" (320×156 on `#f0f4f9`, radius 12px: illustration tiles 52×52, radius 8px, with a pager, and "Upload"). "+ Label" as an outlined chip 77×28. Fields 520×40, outlined, 14px/20px, grouped under 20px icons: First name and Last name (▾ shows the other name fields), Company and Job title, Email with "Add email", Phone with a country select and "Add phone", "Add address" as a full-width pill 520×40 on `#f0f4f9`, the birthday as Month ▾, Day and "Year (optional)", Notes 520×80 |
| A contact | A snackbar "New contact created" with Undo. Back at the top left; star, "Edit" filled 74×40 `#0b57d0`, delete and ⋮ at the top right; the 162px picture (a letter on a muted colour, with a small + for a photo) and the name 400 28px/36px `#1f1f1f`; quick actions as 40px round tonal buttons (`#c2e7ff` with `#001d35`, grey when unavailable) labelled under each in 500 11px/16px: Email, Schedule, Chat, Video; "+ Label"; a "Contact details" card 520px wide on `#f0f4f9`, radius 16px, padding 16px, title 500 16px/20px, rows with icons: the address as a `#0b57d0` link, "Add phone number", "Add birthday" |
| Merge & fix | The entry in the column carries a red count (24×20, `#b3261e`, radius 12px, 500 12px/16px white). The page: "Easy ways to fix up your contacts" (500 16px/24px) with an illustration; the fixes as rows 372×85 (the chosen one `#c2e7ff`): "Merge duplicates" 16px/24px and "1 person with duplicate listings" 14px/20px `#444746`. On the right "Merge duplicates (1)" 400 22px/28px `#444746` and "Merge all" filled 109×40 `#0b57d0`; each suggestion is a card 574×138, white, radius 16px, 1px `#747775`, with the duplicates side by side (a 32px letter avatar, the name 500 16px/24px, the address 14px/20px), "Dismiss" as a text button and "Merge" tonal 97×40 `#c2e7ff`. After merging: a snackbar "<name> has been merged" with Undo; the card turns `#f0f4f9` with the merged contact (both addresses) and "View"; the fix reads "No one with duplicate listings" with a check |

### The rest, read later the same day

At 1770×1033 CSS pixels. Nothing was saved or imported.

| Part | Google Contacts |
| --- | --- |
| A row under the pointer | A drag handle and a checkbox take the picture's place; a copy icon follows the address; at the end a star, a pencil ("Edit contact") and ⋮: Print, Export, Hide from contacts, Delete |
| Selection | A bar over the list: a select for All or None, Save contact, Merge, Manage labels, Send email, and More (Print, Export, Delete) |
| List header | Print, Export and "List settings" (Display density, Change column order) as icons at the right |
| Edit | The form of a new contact, filled: First name and Last name (an arrow opens the other name fields), Company and Job title, each address with a label and "Add email", a phone with a country select and "Add phone", "Add address", the birthday as month, day and an optional year, Notes; "Show more" adds significant date, website, related person and custom field. Save stays grey until something changes |
| Export | A dialog 348×396, radius 28px: which contacts, and the format as radio buttons: Google CSV, CSV for Outlook only, vCard for Android or iOS; Cancel and Export |
| Import | A dialog 450×352, radius 28px: "To get started, select a file. Use a CSV or vCard format or our template", "Select file" filled, a line on syncing a phone's contacts, Cancel and Import, grey until a file is chosen |
| Create label | A dialog 368×240, radius 28px: one outlined field "New label", Cancel and Save |
| Other contacts | People one has written to and not saved. The same table without Print; a row offers Send email, Copy email, Add to favorites and "Save contact" |
| Frequent | "Frequently contacted": saved and unsaved people in one table |
| Trash | A note that contacts stay 30 days, with "Empty Trash now"; the columns Name, "Why in Trash?" ("Merged with duplicate contact") and Date deleted; a row offers Recover |
| Directory | Not offered in this organization's Contacts: the colleague appears under Other contacts and Frequent only |

## Open Workspace personal address book

Desktop rows are 56px with 36px avatars. The creation control is 56px tall with 16px corners. The list has a selection toolbar, keyboard-accessible row actions, configurable density and column order. At widths up to 760px the navigation moves into a drawer. The list shows names and addresses with 48px selection targets. The primary create action remains in the list header.

The desktop detail uses a 162px avatar, a 520px information card, linked addresses and telephone numbers, and communication actions. Chat and video require a reachable workspace member and the corresponding installed service. Compact avatars are 96px. The editor occupies the content area on desktop and the viewport on phones. Save stays in its top bar, disabled until a change is made. Closing a dirty editor offers to keep editing. The full display name and optional pronunciation remain available for international names. The country selector inserts the chosen calling code without inferring a country from a person's language.

Deleting a personal contact moves it into the owner's Trash for 30 days. The immediate Undo action for a merge restores the previous survivor only if its saved revision still matches. A later recovery from Trash restores the removed contact separately. Permanent deletion and emptying Trash require confirmation. See the [database scenarios](../../apps/api/src/personal-contacts.test.ts) and [desktop and compact browser scenarios](../../tests/contacts-management.spec.ts).

The Google new-contact editor was rechecked on 2026-12-11 at 1440×903 CSS pixels. The top Save button measured 80×40, disabled on the blank form. OWS was exercised at 1440×900 and 390×844 CSS pixels in both color schemes. Before these changes, a single label pushed the first phone row to y=612. The account's content and the working screenshots stay outside the repository.

## Not measured

A narrow window, a contact with every kind of field filled, and the printed list.
