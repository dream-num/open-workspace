/*
 * The models (decision 0018; docs/design/models.md). One module, `models`, calls every model; the others say in
 * their manifests where they use one, each place a use with an id of their own, so that Admin › Apps › AI models
 * lists them without a central list (ADM-02) and an administrator chooses which model serves which use.
 */

/**
 * What a use asks of a model. `chat` is a capable model that holds a conversation; `fast` a cheaper, quicker one for
 * short completions; `vision` one that reads images; `embedding` turns text into vectors; `speech` reads text aloud;
 * `transcription` turns speech into text. Each kind has a default model, so one connection is enough to begin.
 */
export const modelKinds = ["chat", "fast", "vision", "embedding", "speech", "transcription"] as const;
export type ModelKind = (typeof modelKinds)[number];

/** What a use needs beyond its kind; Admin offers it only the models that can. */
export const modelNeeds = ["tools", "structured-output", "images-in"] as const;
export type ModelNeed = (typeof modelNeeds)[number];

/** One place in one module that needs a model, declared in the module's manifest. */
export interface ModelUseDeclaration {
  /** `<module>.<name>`, such as `minutes.summary`: the module's id comes first. */
  id: string;
  kind: ModelKind;
  needs?: ModelNeed[];
  /** A few words for Admin, and a sentence saying what the model is asked to do. English; translations are the page's. */
  label: string;
  description: string;
  /**
   * Whether someone usually waits for the answer on a page (`interactive`, the default) or the work runs in the
   * background (`batch`). Interactive calls go first on a connection's queue.
   */
  priority?: "interactive" | "batch";
}

/** The form of a use's id. */
export const MODEL_USE_ID = /^[a-z][a-z0-9]*\.[a-z][A-Za-z0-9]*$/;
