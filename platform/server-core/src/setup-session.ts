/*
 * A session the set-up link started (FR1), until the deployment has an administrator who can sign in. Identity marks
 * the principal of such a session; the pipeline and every route the host guards hold it to what making the
 * administrator needs (platform/core/src/setup.ts, `setupSessionCapabilities`), whatever else its person may be
 * by then: whoever held an earlier link keeps nothing of it once the next is printed.
 */
export const principalSetup = Symbol("set-up session");
/** The organization the set-up is for, on a principal Identity marked as a set-up session. */
export type WithSetup = { [principalSetup]?: { workspace: string; sessionId: string } };
