# 0097 The call stays in the tab, held by the shell, and a tab is in one call

Date: 2026-12-11. Status: accepted, by the owner. Extends [decision 0096](0096-chat-captures-beyond-google-chat.md) (one capture source, and what keeps running across pages) and keeps to [decision 0006](0006-chat-and-meet-built-here.md) (Meet built here).

## Context

The workspace shows every app in one tab: a link to a Doc in a meeting's chat, a file a person is asked to look at, the Drive a person goes to for something to present, all change the page. Until now a meeting's room was part of Meet's page, so changing the page unmounted the room, stopped capture and left the call. The owner asked on 2026-12-10 that the call go on while the person moves in the workspace, with the controls of the call at hand, and that a screen recording in Chat follow the person the same way.

Google Meet keeps a meeting in a tab of its own, so the other Google apps never replace it; its answer to working beside a call is picture-in-picture (MC2). The workspace's apps share one tab, so the call has to be kept by the tab itself.

## Decision

1. **The shell holds what must keep running, above the routes** (`platform/client-core`, `kept`; CAP-003). A module hands it a part with `keep(slot, key, node)`; the shell draws the part once, into an element of its own, beside the routes. The module's page shows it with a `KeptPlace`, and everywhere else the element stands in the dock. The element is moved, not drawn again: moving keeps React's state and keeps media elements playing, where drawing the part under another parent would start it anew.
2. **Meet's room is that part.** Nothing of the room is rewritten: its state, its media session, its captions and its panels stay as they are, and it draws the docked call instead of the stage while its page is not open. The docked call is one component that knows nothing of its container, so that picture-in-picture (MC2) draws the same one in its own window.
3. **A tab is in one call at a time, and so is a browser.** The page of another meeting in the same tab offers to go back to the call or to leave it, and another tab says the person is in a call there and does not join (tabs tell each other over the call presence that CP1 added). A second join of the same person from the same browser would play the call twice and feed back.
4. **The docked call follows Material Design 3** where Google has no counterpart to measure: a floating surface with large corners, icon buttons, a tonal button back and a filled error button to leave ([ui/meet.md](../ui/meet.md#the-call-while-elsewhere-mc1)).
5. **The stage of a decision it serves is `discuss`** (decision 0084, section 5): the meeting goes on while the person fetches what is discussed.

## Alternatives not taken

- **Lifting the call's state out of the room into a store of its own.** The room holds dozens of pieces of state and hooks that took many packages to build; moving them all is a large rewrite with a large risk, for the same result.
- **Opening every other app in a new tab during a call.** It breaks links that people expect to open in place, and leaves the person with many tabs, which the workspace's single-tab shell exists to avoid.
- **Leaving the call when the page changes, as before, and offering to rejoin.** Rejoining costs seconds of silence and drops what was on: captions, the hand, a shared screen.
- **Letting a second tab join as a second device.** It doubles the person in the call and plays the call twice in one browser.

## Consequences

- Any module can keep a part across pages the same way; Chat's screen recording is the next (CAP-003).
- A part kept by the shell draws in the dock with the shell's stylesheets around it, not its page's: its styles may not depend on its page's ancestors.
- Reloading the page still ends what was kept; Meet joins again as before.
- The docked call has not been compared with a Google product yet: that needs a Google Meet call joined in the test workspace, which asks for the camera and the microphone, and only the owner may allow those ([ui/meet.md](../ui/meet.md#the-call-while-elsewhere-mc1)).
