# 0057 The first run follows what was installed and is led by the agent

Date: 2026-11-23. Status: accepted.

## Context

Installing ends today with a link that makes the first administrator, and nothing leads from there to a workspace that is set up: models, features, the agent and the organization are each a page of Admin to find. Google has nothing to follow here, since nobody installs it. On 2026-11-23 the owner set out the steps from the command to the workspace and the first day after it, asked that a newcomer find the workspace clever at once, with an agent living in it, and named OpenClaw's first run as a reference.

What OpenClaw does was read in its documentation the same day: it keeps a model and its credential only after an answer came back through them, and a new agent settles who it is in a short first conversation, a name, a line on its character and a choice of pictures, which happens once ([its first-run pages](https://docs.openclaw.ai/start/bootstrapping)).

## Decision

1. **Set-up pages, not Admin, come first**, and they show the steps of what was installed: the administrator and the organization, models, the agent, features, then the workspace ([requirements-first-run.md](../requirements-first-run.md)).
2. **A model is kept once it has answered**, and its answer is the agent's first words on the page.
3. **The agent introduces itself in conversation** and its person picks its name, character and picture there; a form stays in Settings for later.
4. **The agent can do the set-up with the administrator**: it reads Admin's settings as context and proposes changes the administrator confirms.
5. **The first day shows by doing**: real work offered at once, a welcome mail where the workspace's own mail server is installed, a partner invited in one step, and one small act of the agent's own within the hour where that is on.
6. **Nothing is on by passing a page.** Proposals are ticked and confirmed (decision 0054), every step can wait, and what is left stays listed in Admin.
7. **Every step is a capability**, so a script or an agent can install and set up a workspace without a page.

## Alternatives

- A tour of the interface with arrows and tips. Not chosen: it shows where buttons are, not what the workspace does for its person.
- Dropping the administrator into Admin with a checklist only. Kept as the fallback of point 6, not as the first thing seen.
- A fixed form for the agent's name and face. Kept in Settings; the conversation is what makes the agent someone on the first day.

## Consequences

- Packages FR1 to FR3 join the roadmap.
- A module declares its set-up step in its manifest.
- Whether a workspace has accounts of its own, for a team without a sign-in service, is open in the requirements and has to be settled before FR1's first page.
