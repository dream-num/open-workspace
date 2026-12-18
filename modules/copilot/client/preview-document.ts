import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";

const tags = new Set(("html head title body style main section article aside header footer nav div span p h1 h2 h3 h4 h5 h6 " +
  "b strong em i small u s sup sub bdi time mark q blockquote br hr code pre ul ol li dl dt dd table thead tbody tfoot tr th td caption " +
  "figure figcaption details summary label input output progress meter").split(" "));
const attrs = new Set("id class dir lang title style role aria-label aria-hidden open for type checked name value min max step colspan rowspan scope".split(" "));
const baseStyle = "html{font:14px/1.55 system-ui;overflow-wrap:anywhere}*{box-sizing:border-box}body{margin:0;padding:16px}summary,label{cursor:pointer}table{border-collapse:collapse;max-width:100%}@media(max-width:360px){body{padding:10px}main>h1{font-size:clamp(1.4rem,8vw,2rem)}}";
const policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

// A track that fits the viewport can still spill past the panel's padding.
function responsiveTracks(css: string) {
  return css.replace(/\bminmax\(\s*(\d+(?:\.\d+)?(?:px|rem|em))\s*,\s*(\d+(?:\.\d+)?fr)\s*\)/gi, "minmax(min(100%, $1), $2)");
}

/** Parse without a browser or a network. Only a passive document and local controls can cross into the frame or a new Site. */
export function previewDocument(source: string) {
  if (!source.trim() || source.length > 48_000) return;
  const doc = parse(source);
  let count = 0;
  let title = "";
  let visible = false;
  let filtered = false;
  function clean(parent: DefaultTreeAdapterTypes.ParentNode, depth: number, inBody = false): boolean {
    if (depth > 36) return false;
    const children: DefaultTreeAdapterTypes.ChildNode[] = [];
    for (const node of parent.childNodes) {
      if (++count > 1800) return false;
      if ("value" in node) {
        if ("tagName" in parent && parent.tagName === "style") node.value = responsiveTracks(node.value);
        if (inBody && node.value.trim()) visible = true;
        children.push(node);
        continue;
      }
      if (!("tagName" in node)) continue;
      const tag = node.tagName;
      if (tag === "meta" && !node.attrs.some(a => a.name === "http-equiv")) continue;
      if (!tags.has(tag) || node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
        (tag === "input" && !node.attrs.some(a => a.name === "type" && /^(checkbox|radio|range)$/.test(a.value)))) {
        filtered = true;
        continue;
      }
      node.attrs = node.attrs.filter(attr => {
        if (tag === "head" || !attrs.has(attr.name) || attr.namespace) {
          if (attr.name.startsWith("on") || attr.name.startsWith("data-")) filtered = true;
          return false;
        }
        if (attr.name === "style") attr.value = responsiveTracks(attr.value);
        return true;
      });
      if (tag === "style" && node.childNodes.some(n => "value" in n && /<\/style/i.test(n.value))) return false;
      if (tag === "title" || tag === "h1") {
        const text = node.childNodes.map(n => "value" in n ? n.value : "").join("").trim();
        if (!title) title = text.slice(0, 120);
      }
      if (!clean(node, depth + 1, tag === "body" || (inBody && tag !== "style"))) return false;
      children.push(node);
    }
    parent.childNodes = children;
    return true;
  }
  if (!clean(doc, 0) || !visible) return;
  const root = doc.childNodes.find(node => "tagName" in node && node.tagName === "html");
  if (!root || !("tagName" in root)) return;
  const head = root.childNodes.find(node => "tagName" in node && node.tagName === "head");
  if (!head || !("tagName" in head)) return;
  const settings = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="' +
    policy + '"><style>' + baseStyle + '</style>';
  head.childNodes.unshift(...parseFragment(settings).childNodes);
  return { title, filtered, html: "<!doctype html>" + serialize(doc) };
}
