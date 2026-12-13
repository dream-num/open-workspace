/**
 * The token set of the pack `slack`: the stylesheet built from `tokens/` and the contexts it has. A module of its own,
 * plain data, so that `interfaces/tools/tokens.mjs` can check the contexts against the resolver without loading the
 * pack's frames.
 */
export const tokens = {
  stylesheet: "tokens.css",
  contexts: {
    theme: ["light", "dark"],
    palette: ["blue", "slate", "emerald", "plum"],
    shape: ["default", "soft", "square"],
    font: ["default", "system", "serif"],
  },
} as const;
