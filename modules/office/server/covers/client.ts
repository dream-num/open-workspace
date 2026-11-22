import type { CoverUnit, ModuleStatus } from "@open-workspace/core/api";

/*
 * The workspace's side of the covers service (services/covers): it asks the service whether it can draw and hands
 * it a file's content to draw. The service is reached over HTTP like any outside service, with a timeout, and its
 * answer about itself is kept for a few seconds so that a page full of files asks it once.
 */

/** What the service refused: content it cannot draw, or itself not there or busy, for `retryAfter` seconds. */
export class CoverRefused extends Error {
  readonly content: boolean;
  readonly retryAfter?: number;
  constructor(message: string, content: boolean, retryAfter?: number) {
    super(message);
    this.name = "CoverRefused";
    this.content = content;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export interface CoverImage { bytes: Uint8Array; crop?: string }

/** How long a cover may take, waiting in the service's line included: two of its renders, which it gives up after 15 s. */
const RENDER_TIMEOUT = 40_000;
/** How long the service's answer about itself is kept. */
const STATUS_TTL = 10_000;
const STATUS_TIMEOUT = 3_000;

export function createCoversClient(options: { url?: string; token?: string; license?: string; fetch?: typeof fetch }) {
  const base = options.url?.replace(/\/+$/, "");
  const call = options.fetch ?? fetch;
  const headers = (more: Record<string, string> = {}) => ({
    ...more, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.license ? { "univer-license": options.license } : {}),
  });
  let known: { at: number; status: Promise<ModuleStatus["covers"]> } | undefined;

  async function ask(): Promise<ModuleStatus["covers"]> {
    if (!base) return { ready: false, reason: "service" };
    try {
      const response = await call(`${base}/health`, { headers: headers(), signal: AbortSignal.timeout(STATUS_TIMEOUT) });
      if (!response.ok) return { ready: false, reason: "service" };
      const answer = await response.json() as { ready?: boolean; reason?: string };
      if (answer.ready) return { ready: true };
      return { ready: false, reason: answer.reason === "page" ? "page" : answer.reason === "browser" ? "browser" : "service" };
    } catch {
      return { ready: false, reason: "service" };
    }
  }

  return {
    /** Whether covers can be drawn: the service is set, it answers, and it has its render page and a browser. */
    status(): Promise<ModuleStatus["covers"]> {
      if (!known || Date.now() - known.at > STATUS_TTL) known = { at: Date.now(), status: ask() };
      return known.status;
    },
    async render(unit: CoverUnit, content: unknown): Promise<CoverImage> {
      if (!base) throw new CoverRefused("No covers service is set: WORKSPACE_COVERS_SERVICE_URL names none.", false);
      let response: Response;
      try {
        response = await call(`${base}/covers/${unit}`, {
          method: "POST", headers: headers({ "content-type": "application/json" }), body: JSON.stringify(content), signal: AbortSignal.timeout(RENDER_TIMEOUT),
        });
      } catch (error) {
        known = undefined;
        throw new CoverRefused(`The covers service did not answer: ${error instanceof Error ? error.message : String(error)}`, false, 5);
      }
      if (response.ok) return { bytes: new Uint8Array(await response.arrayBuffer()), ...(response.headers.get("x-cover-crop") ? { crop: response.headers.get("x-cover-crop")! } : {}) };
      const message = await response.json().then((answer) => (answer as { message?: string }).message, () => undefined) ?? `The covers service answered ${response.status}.`;
      const after = Number(response.headers.get("retry-after"));
      throw new CoverRefused(message, response.status === 422 || response.status === 413, Number.isFinite(after) && after > 0 ? after : undefined);
    },
  };
}
