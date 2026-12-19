import type { OrgTemplateKind } from "@open-workspace/core/document-management";
import { portableSnapshot, type WorkspaceFile } from "@open-workspace/core/files";
import { kindById } from "@open-workspace/client-core/apps";
import { translate, type Locale } from "@open-workspace/client-core/i18n";

const extensions: Record<OrgTemplateKind, string> = {
  doc: ".docx,.doc,.txt,.md,.json",
  smartdoc: ".docx,.doc,.txt,.md,.json",
  sheet: ".xlsx,.xls,.csv,.tsv,.json",
  slide: ".pptx,.ppt,.json",
  base: ".xlsx,.xls,.csv,.tsv,.json",
  board: ".json",
  pdf: ".pdf,.json",
  site: ".html,.css,.js,.json",
};

export const acceptedFiles = (kind: OrgTemplateKind) => extensions[kind];

export type TemplateImport = { upload: string } | { files: { path: string; content: string }[] } | { text: string };

/** As in the editor shell, a short-lived local editor owns Office conversion. No Drive file is created. */
export async function importTemplate(host: HTMLElement, kind: OrgTemplateKind, files: File[], locale: Locale): Promise<TemplateImport> {
  const invalid = () => new Error(translate("office.admin.library.importFail", locale));
  if (!files.length || files.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 * 1024) throw invalid();
  if (kind === "site") {
    const sources = await Promise.all(files.map(async file => ({ path: file.name, content: await file.text() })));
    if (sources.length === 1 && /\.html$/i.test(sources[0].path)) sources[0].path = "index.html";
    if (!sources.some(file => file.path === "index.html")) throw invalid();
    return { files: sources };
  }
  const [file] = files;
  if (/\.json$/i.test(file.name)) {
    const upload = await file.text();
    if (JSON.parse(upload)?.kind !== kind) throw invalid();
    return { upload };
  }
  if ((kind === "doc" || kind === "smartdoc") && /\.(txt|md)$/i.test(file.name)) {
    const text = await file.text();
    if (!text.trim()) throw invalid();
    return { text };
  }
  const product = await kindById(kind)?.editor?.();
  if (!product) throw invalid();
  const now = Date.now();
  const entry: WorkspaceFile = { id: crypto.randomUUID(), kind, name: file.name, parentId: null, createdAt: now, modifiedAt: now };
  const converter = await product.mount(host, entry, undefined, { locale, formFactor: "desktop" });
  try {
    const data = await converter.exchange?.importFile?.(file);
    if (!data) throw invalid();
    return { upload: portableSnapshot(kind, file.name, data) };
  } finally {
    converter.dispose();
    host.replaceChildren();
  }
}
