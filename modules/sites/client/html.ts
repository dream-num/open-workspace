/** An author-supplied Site attribute serialized into the authored page's HTML. */
export function attribute(name: string, value: string) {
  const escaped = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `${name}="${escaped}"`;
}
