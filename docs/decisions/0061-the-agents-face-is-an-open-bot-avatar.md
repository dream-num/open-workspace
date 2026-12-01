# 0061 An agent's face is an object with eyes, drawn and moved by Open Bot Avatar

Date: 2026-11-23. Status: accepted, by the owner's request of that day. Supersedes points 1 to 3 of [decision 0058](0058-the-agents-face-is-gaze-and-alive.md) and point 1 of [decision 0060](0060-the-agents-face-can-be-adjusted.md). Point 4 of 0058 (one component) and its point 5 (name and character), and points 2 and 3 of 0060 (no upload, where the face is changed), stand.

## Context

Decision 0058 took the DiceBear style Gaze for the picture and Awesome Agent Avatars for its motion; decision 0060 let a person adjust the face within that style. Later the same day the owner asked for another library instead, [Open Bot Avatar](https://dominikscholz.github.io/open-bot-avatar/), and for the requirements to be gone through again with it.

It was read the same evening: the package `open-bot-avatar` 0.3.1 from the public registry, its [repository](https://github.com/DominikScholz/open-bot-avatar) at commit `630f60f7`, and stills of every shape and state drawn with the package itself.

- **What it is.** A specification and a renderer. A face is a definition in JSON: one filled SVG path in a box of 100 by 100, and where the pair of eyes sits (center, spacing, scale). A definition holds geometry only: no color, no picture, no markup, no script. `validateAvatar` checks one before it is drawn and refuses unknown fields.
- **How it is drawn.** The renderer infers a volume from the outline, so the object turns toward what it looks at. A living face is painted to one canvas; a still one is one SVG, made without a DOM, so a server can make it.
- **What it shows.** Six states: `idle`; `thinking`, three dots that hop in place of the body; `working`, ribbons that sweep round the body every few seconds; `waiting`, the eyes flattened to slits; `blocked`, an exclamation mark in place of the body; `done`, a few turns inside a cage of ribbons. Beside the state a mood, `neutral` or `happy`, which shapes the eyes on any state. The eyes blink, wander and follow the pointer. Reduced motion is taken from the system; a face off screen stops, and one under 128 pixels is drawn 30 times a second.
- **The shapes.** Seven come in the package: controller, barbell, mug, lightbulb, chat bubble, sprout, watering can. Sixteen more are in the repository's gallery: book, brain, bull, bunny, camera, cat, cloud, egg, ghost, magnifier, paint brush, palette, rocket, shield, star, witch hat. Its editor gives each a color out of eleven. A new shape is made by describing it to a model with the project's prompt and checking what comes back.
- **License and origin.** MIT for the package and for the gallery; no dependencies; published from GitHub Actions with provenance.
- **Weight**, measured with esbuild on 0.3.1: the entry that mounts a living face is 70.5 KB minified, 29.8 KB gzip; drawing a still and checking a definition, without the mount, 55.7 KB and 24.0 KB.
- **Age.** First published on 2026-11-02, eight releases in three weeks, one author. Version 0.3.0 changed what `thinking` draws and the types a renderer of one's own uses. There is no package for React; its README gives a short component to copy.
- **What it lacks beside the engine of 0058.** No states for listening, speaking, searching, reading or being asleep, and no reactions to a click. Turning the face by dragging is in the project's editor, over the package's `view` option, not in the package.

## Decision

1. **One package draws the face and moves it: `open-bot-avatar`.** `@dicebear/core`, `@dicebear/styles` and `awesome-agent-avatars` are not added.
2. **The set of shapes is the workspace's.** It starts with the twenty-three above: the package's seven, and the gallery's sixteen copied into the Copilot module as data, with the license's notice. An agent's first face is a shape and a color picked from its id, so agents start different without anyone choosing.
3. **What its person changes.** The shape, out of the set; the color, out of the palette of eleven or any other; the color of the eyes; a draw at random; a reset to the first one. The spacing and the form of the eyes belong to the shape and its mood, and the volume stays as the package has it. Every result is drawn by the same renderer, so every one is alive. No upload and no face from elsewhere, as decision 0060 has it.
4. **Six states and a mood, from the run's events.** `thinking` while a model is asked and nothing has come back; `working` while it uses tools or writes; `waiting` when it needs its person, for an answer, a proposal or an approval; `blocked` when it cannot go on, a failure, no model, a budget or a rule; `done` once when a run ends, then `idle`. `happy` when it greets its person and when what it did was accepted. Listening and speaking have no state: dictation shows in the input's own indicator, and the face looks at its person. An agent that is switched off or suspended is shown still.
5. **A still twin from the same package.** The server draws the still SVG for mail, notifications, exports and outside clients. The page shows the still first and puts the living face in its place once the renderer has loaded; with reduced motion asked it keeps the still.
   Image-only recipients can fetch a 96px PNG drawn from that SVG. The versioned address names a shape, body and eye colors, and pose. Access to this public drawing does not identify any person's selection. The server loads the portable rasterizer on the first image request and bounds its local image cache.
6. **Behind one component, at one exact version.** The page reaches the package only through the face component of the client core, loaded apart from the first script. The version is pinned; raising it is a commit of its own, checked against kept stills of every shape and state.
7. **A definition is data that is checked.** The server runs `validateAvatar` on any definition before it is stored or drawn, whatever its source.

## Alternatives

- Keeping Gaze and its motion engine. They offer eleven states and more variety from a seed, and DiceBear is older. Not chosen, by the owner's choice; and here one package does both jobs, a face is an object one can name, "the mug", and a new shape is a small file of data.
- Copying the source into the repository instead of taking the package. Not chosen while releases keep coming; [decision 0005](0005-public-releases-only.md) prefers what the registry released. The license allows it should the project stop.
- Waiting for a version 1. Not chosen: the one component and the pinned version carry the risk, and the kept stills show what an upgrade changes.

## Consequences

- WSA-001 and WAT-01 change with version 1.8 of the Workspace Agent's requirements; SET-012 and SUT-05 with version 1.3 of the first run's.
- WA1 adds `open-bot-avatar` at a released version, with its license in `docs/licenses.md`; the DiceBear packages leave the plan.
- The agent keeps a shape's id and two colors; both pictures are drawn from them.
- Two things the library makes possible are left open in the Workspace Agent's requirements: a face drawn from a description by the workspace's own model, and shapes an organization adds.
