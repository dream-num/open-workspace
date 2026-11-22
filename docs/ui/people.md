# People: the picker, the @ menu and the person card

The parts every app uses to find, mention and show people (`platform/client-core/src/people`, PE1, [decision 0030](../decisions/0030-people-and-mentions.md)), after Google's people suggestions in the Share dialog, the @ menu of Docs and Chat, and the hover card of Gmail, Chat and Docs. Built 2026-11-22. The rows take the measures already recorded for Google's Share dialog ([drive.md](drive.md#the-share-dialog-as-google-has-it)); the @ menu and the card are not measured yet: they are captured in the owner's Chrome with a document and a person's card open ([references.md](references.md)).

| Part | Google | Here |
| --- | --- | --- |
| A suggestion | A row with a 32 px picture or initial, the name over the address | The same: 48 px rows, 8 px by 16 px, picture or initial in a 32 px circle (`#e8def8` behind the initial), name 14/20 px weight 500, address 12/16 px `#444746`; a group's mark and "Group" where there is no address; "Guest" as a tag; hover and the active row `rgb(31 31 31 / 8%)` |
| Order | People in the document first, then recent contacts, then the directory | The place's people, the recent ones, the directory, each group of rows headed "Already here", "Recent" and "Directory" in 12/16 px weight 500 when more than one is there |
| The picker | A field that suggests under it as one types | A combobox of 40 px with the suggestions on the menu surface (radius 4 px, the two shadows of the Share dialog's), driven from the keyboard: up, down, Enter or Tab, Escape |
| The @ menu | Opens on @ under the caret, 320 px wide | Opens under the comment box, 320 px wide, radius 8 px; it takes the arrows, Enter, Tab and Escape before the editor while open; "No one matches" when nothing does |
| Someone who cannot open the file | "Bob doesn't have access" with Share and its role | A notice under the comment box: who cannot open the file, "Don't share" and "Share as commenter", then what was done |
| The card | Opens on hover after a moment: picture, name, address, local time, actions in a row | Opens after 500 ms on hover, at once on focus, closes 300 ms after the pointer leaves: 360 px, padding 16 px, radius 8 px; a 64 px picture, the name in 22/28 px, the address 14/20 px; local time, availability and groups as facts; round 40 px actions for Chat, mail, a video call and scheduling where those apps are here and on, mail falling back to the address |

## What differs

- The editors' comment box is the Univer SDK's and opens no menu on @ itself in 1.5.2; the workspace opens its own there and writes the person as the SDK's own mention ([decision 0048](../decisions/0048-directory-reads-access-as-nobody.md)).
- Free and busy on the card waits for the calendar (L1); the actions of Chat, Meet and Calendar wait for their apps and are left out until then.
