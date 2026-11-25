/**
 * The token set of the pack `google`: the stylesheet built from `tokens/` and the contexts it has. A module of its own,
 * plain data, so that interfaces/tools/tokens.mjs can check the contexts against the resolver without loading the
 * pack's frames.
 */
export const tokens = {
  stylesheet: "tokens.css",
  // The contexts of `tokens/theme.resolver.json`; interfaces/tools/tokens.mjs checks that they agree.
  contexts: { theme: ["light", "dark"], shape: ["default", "soft", "square"], font: ["default", "system", "serif"] },
} as const;
