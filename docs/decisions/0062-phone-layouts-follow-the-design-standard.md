# 0062 On a phone the default client follows the design standard; Google's page is compared only where one exists

Date: 2026-11-24. Status: accepted, by the owner's answer of that day. Changes rule 1 of [ui/references.md](../ui/references.md#how-a-screen-is-replicated) for the phone width; the rule for the desktop width stands.

## Context

A screen of the default client is replicated from the Google product it follows, captured signed in "at 1440×900 and at 390×844". The second width stayed open in most parts, at first because Chrome's window stops at 606px. On 2026-11-24 it was read in a browser that emulates a phone ([what Google serves to a phone browser](../ui/references.md#what-google-serves-to-a-phone-browser)). Google Account, the Admin console and Drive have pages for a phone browser, and Drive's is an older Drive without New and without a menu on a file. The Docs, Sheets and Slides home, Chat, Calendar and Workspace Studio have none: a phone is sent to a marketing page, to the app's download page or to the desktop page. Google's phone products are its apps, which cannot be read for computed styles.

So the capture the rule asks for does not exist for most parts, and where it exists it is not always the better model. Asked, the owner answered that the phone does not have to be held as strictly: there are design standards, and the phone layouts converge on those.

## Decision

1. **The desktop width is unchanged.** A screen is captured from the Google product at 1440×900, measured, built and set beside it.
2. **On a phone the design standard decides.** A phone layout is built from the interface pack's tokens, which carry the colors, type, shapes and spacing measured on Google's desktop pages, and, where the tokens say nothing, from Material Design 3's guidance for compact windows: navigation in a modal drawer or a bar, one column, touch targets of 48px and never under 44px, dialogs that keep 16px from the edges. This is the published default that "A number is not a question" in the repository guide asks for.
3. **Google's phone page is compared where one exists, and it informs.** Today that is Google Account, the Admin console and Drive's mobile pages. Its measures are recorded in the part's page; the workspace follows them where they agree with the standard and writes down where it does not and why. A part does not take a function away because Google's phone page lacks it.
4. **What holds a phone layout.** The end-to-end tests at 390×844: no sideways scrolling, and the measures the part's page records, touch targets among them, on both databases where data is involved. They replace the side-by-side capture as the acceptance at this width.
5. **A part's page says which case it is**: compared with Google's phone page, or built to the standard because Google has none.

## Alternatives

- Keeping the rule as it was. Not possible: the page to capture does not exist for most products.
- Following Google's apps for Android or iOS. Not chosen: their measures cannot be read, only estimated from pictures, which rule 2 of the same page forbids.
- Following Google's phone pages wherever they exist, exactly. Not chosen: Drive's is older than its desktop and has no way to make or act on a file.

## Consequences

- The open "signed-in 390×844 comparison" of G2, MW1, U1, C1, A3, F1, X5 and M1 ends with the record of what Google serves. MW1, whose only open point it was, is done.
- The dark theme and the desktop pages not yet read are not touched by this decision and stay open in their packages.
