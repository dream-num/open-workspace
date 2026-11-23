# 0043 The agents' faces come from open CC0 robot and creature styles, drawn from a seed, and their names from lists per language

Date: 2026-11-22. Status: accepted, by the owner's request and answer of that day; points 1, 2 and 4 superseded by [decision 0058](0058-the-agents-face-is-gaze-and-alive.md).

## Context

Every agent is offered with a name, a persona and a picture, which its person keeps or changes (WSA-001). The supplement left open which names and pictures ship. The owner asked for cute open-source designs and names that are fun and fit a company, with people free to choose their own; asked, the owner chose robots and creatures over human-like faces.

The choices were to draw a set for the project, to take an emoji set (OpenMoji is CC BY-SA, whose share-alike reaches what is made from it; Twemoji's graphics are CC BY), or to take a generator. DiceBear (`@dicebear/core`, MIT) draws an avatar from a seed in one of many styles, each under its creator's license; in `@dicebear/styles` 10.6, most are CC0 1.0, some CC BY 4.0, and four "free for personal and commercial use", which is not a license [decision 0019](0019-licenses.md) can check.

## Decision

1. **DiceBear, with CC0 styles only.** The built-in pictures are drawn with `@dicebear/core` from five CC0 1.0 styles of `@dicebear/styles`: `pixelbot` and `voxel-bot` (robots), `critters` (small creatures), `thumbs` (soft round characters) and `clay` (modelled figures). No other style is bundled, so no attribution is owed and nothing human-looking is offered by default. They are SVG, drawn on the server, kept with the agent as a picture like an upload, and never fetched from DiceBear's public service.
2. **A seed per agent.** An agent's first picture is drawn from its id, so two agents differ; its person can draw again (a new seed), choose the style and a background from the workspace's palette, or upload a picture of their own. An organization can limit the styles offered, turn uploads off, or add pictures of its own.
3. **Names from lists per language.** The workspace ships twelve names in English and twelve in Chinese, short, friendly and fit for a company, kept as messages in the Copilot module's catalogs; the first name is drawn from the list of the person's language. An organization can replace or extend the list. A name is checked against the directory so that no agent takes a member's name, and wherever it appears it is followed by whose agent it is ("Mochi · Ada's agent").
4. **A face that shows what it is doing.** The picture is shown in a ring whose state follows the agent's: idle, thinking, working, waiting for its person, done, stopped, failed; motion is reduced where the person's system asks for it.

## Consequences

- WA1 adds `@dicebear/core` and `@dicebear/styles` (MIT; the five CC0 styles imported by name) to the root `package.json` with their licenses in `docs/licenses.md`, the names to the Copilot catalogs, and the pictures to the agent's record.
- The English list proposed: Mochi, Pixel, Nova, Atlas, Juniper, Echo, Orbit, Sage, Biscuit, Comet, Kiwi, Tofu. The Chinese list is written in the catalog by WA1 and reviewed by the owner.
- The supplement's open question on names and pictures is settled.
