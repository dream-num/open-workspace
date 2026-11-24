import { PROOF_HEADER } from "@open-workspace/core/protection";

/*
 * Proofs on the requests that reach protected content (EN2, decision 0044), for every part of the page at once: the
 * shell's reads of a file, the editors' collaboration requests through Univer's HTTP service (XMLHttpRequest in a
 * browser) and its session tickets. A browser that has no key adds nothing and loads nothing; one that has a key loads
 * browser-key.ts at its first such request and signs each one. The polls an open editor makes every few seconds keep
 * the key's proof fresh, which keeps its collaboration connection open (ENT-022).
 *
 * In the first script: small, and it imports the signing only when it is needed.
 */

/** The same-origin paths whose requests carry a proof: the files' entries and content, and the editors' service. */
const PROVED = [/^\/workspace-api\/files\//, /^\/universer-api\//, /^\/workspace-api\/browser\/current$/];
const KEY_MARK = "ow-browser-key";

const needsProof = (method: string, url: string) => {
  try {
    const address = new URL(url, window.location.origin);
    return address.origin === window.location.origin && PROVED.some((pattern) => pattern.test(address.pathname)) && Boolean(localStorage.getItem(KEY_MARK)) && Boolean(method);
  } catch {
    return false;
  }
};
const sign = async (method: string, url: string) => {
  try {
    return await (await import("./browser-key")).proof(method, url);
  } catch {
    // No proof is a refusal of protected content, which the page explains; nothing else is held up.
    return undefined;
  }
};

/** Adds proofs to fetch and XMLHttpRequest, once. */
export function installProofs() {
  const scope = globalThis as typeof globalThis & { __owOriginalFetch?: typeof fetch };
  if (typeof window === "undefined" || scope.__owOriginalFetch) return;
  const original = window.fetch.bind(window);
  scope.__owOriginalFetch = original;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!needsProof(method, url)) return original(input, init);
    const signed = await sign(method, url);
    if (!signed) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(PROOF_HEADER, signed);
    return original(input, { ...init, headers });
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const target = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    target.set(this, { method: method.toUpperCase(), url: String(url) });
    return (open as (...values: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const asked = target.get(this);
    if (!asked || !needsProof(asked.method, asked.url)) return send.call(this, body);
    // The proof is signed before the request leaves; sending waits for it.
    void sign(asked.method, asked.url).then((signed) => {
      if (signed) this.setRequestHeader(PROOF_HEADER, signed);
      send.call(this, body);
    });
  };
}
