import { lazy, Suspense, useEffect, useState } from "react";
import { Drive, drivePages } from "./drive/Drive";
import { useLocale, useT } from "./i18n";
import { ancestry, isContainer, isOffice, isTrashed, kinds, officeKinds, type WorkspaceFile } from "./model";
import { errorText, filePath } from "./shell";
import { listFiles, subscribe } from "./storage";

// Drive is the page most visits start on; the other pages load when the address first names them.
const Editor = lazy(() => import("./editors/editor"));
const Preview = lazy(() => import("./drive/Preview").then((module) => ({ default: module.Preview })));
const ProductHome = lazy(() => import("./home/ProductHome").then((module) => ({ default: module.ProductHome })));
const getRoute = () => window.location.hash.slice(1) || "/";

/**
 * The application shell: it keeps the file catalog in step with storage and shows the page the address names.
 * `#/file/:id` is an editor or the Drive viewer, `#/doc` and its siblings are product home pages, and
 * everything else is a page of Drive.
 */
export function App() {
  const locale = useLocale();
  const t = useT();
  const [route, setRoute] = useState(getRoute);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    let pass = 0;
    function reload() {
      const version = ++pass;
      void listFiles().then((current) => { if (pass === version) setFiles(current); })
        .catch((error: unknown) => { if (pass === version) setError(errorText(error)); });
    }
    reload();
    const unsubscribe = subscribe(reload);
    return () => { pass++; unsubscribe(); };
  }, []);
  useEffect(() => {
    const change = () => setRoute(getRoute());
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);

  const [, page = "", id] = route.split("/");
  const all = files ?? [];
  const selected = page === "file" || page === "folder" || page === "project"
    ? all.find((file) => file.id === id && !isTrashed(all, file) && (page === "file" || isContainer(file.kind))) : undefined;
  const product = officeKinds.find((kind) => page === kind);
  // The tab title names the product, and the open file before it, as the Google editors do.
  const titleProduct = product ?? (page === "file" && selected && isOffice(selected.kind) ? selected.kind : undefined);
  const tabTitle = titleProduct ? `${page === "file" ? `${selected?.name} - ` : ""}Open ${t(kinds[titleProduct].product)}`
    : `${selected?.name ?? t(drivePages[page as keyof typeof drivePages] ?? "Home")} - Open ${t("Drive")}`;
  useEffect(() => { document.title = tabTitle; }, [tabTitle]);

  if (!files) return <main className="message" role={error ? "alert" : "status"}>{error || t("Opening your workspace…")}</main>;
  if (page === "file") {
    const parents = selected ? ancestry(all, selected) : [];
    const back = parents.length ? filePath(parents[parents.length - 1]) : "#/files";
    if (!selected || isContainer(selected.kind)) return <main className="message"><h1>{t("File unavailable")}</h1><a href="#/files">{t("Back to files")}</a></main>;
    if (selected.kind === "upload") return <Suspense fallback={<main className="message" role="status"/>}>
      <Preview key={selected.id} file={selected} files={all} back={back}/></Suspense>;
    if (isOffice(selected.kind)) return <Suspense fallback={<main className="message" role="status">{t("Loading editor…")}</main>}>
      {/* Remounting on a language change lets the editor load the SDK locale pack for that language. */}
      <Editor key={`${selected.id}:${locale}`} file={selected} kind={selected.kind} back={back}/>
    </Suspense>;
  }
  // Each product has its own home page, laid out like the Google Docs, Sheets and Slides home screens.
  if (product) return <Suspense fallback={<main className="message" role="status"/>}>
    <ProductHome key={product} kind={product} files={all}/></Suspense>;
  return <Drive route={route} files={all}/>;
}
