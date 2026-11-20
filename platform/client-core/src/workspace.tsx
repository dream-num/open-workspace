import { lazy, Suspense, useEffect, useState } from "react";
import { useSession } from "./account";
import { appById, appName, appOfKind, homeApp, kindById } from "./apps";
import { useT } from "./i18n";
import { ancestry, isContainer, isTrashed, type WorkspaceFile } from "./model";
import { errorText, filePath } from "./shell";
import { listFiles, subscribe } from "./storage";

// The editor shell loads with the first file that needs it, and the sign-in page only where people sign in.
const EditorShell = lazy(() => import("./editor/Editor"));
const SignIn = lazy(() => import("./SignIn"));
const getRoute = () => window.location.hash.slice(1) || "/";

/**
 * The frame every app runs in: it keeps the file catalog in step with storage and shows the page the address
 * names. `#/file/:id` opens a file with the app that makes its kind, `#/<app id>` and everything under it is
 * that app's page, and every other address belongs to the home app. A workspace with accounts shows none of
 * it to someone who has not signed in: they get the sign-in page, and come back to the address they asked for.
 */
export function Workspace() {
  const t = useT();
  const [route, setRoute] = useState(getRoute);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [error, setError] = useState("");
  const who = useSession();
  const mustSignIn = Boolean(who && !who.principal);
  // Whose files to list is known once the server has said who this is, or that there is no server.
  const known = who !== undefined && !mustSignIn;

  useEffect(() => {
    if (!known) return;
    let pass = 0;
    function reload() {
      const version = ++pass;
      void listFiles().then((current) => { if (pass === version) setFiles(current); })
        .catch((error: unknown) => { if (pass === version) setError(errorText(error)); });
    }
    reload();
    const unsubscribe = subscribe(reload);
    return () => { pass++; unsubscribe(); };
  }, [known]);
  useEffect(() => {
    const change = () => setRoute(getRoute());
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);

  const [, first = "", id] = route.split("/");
  const all = files ?? [];
  const opening = first === "file";
  const file = opening ? all.find((entry) => entry.id === id && !isTrashed(all, entry) && !isContainer(entry.kind)) : undefined;
  const kind = file && kindById(file.kind);
  const app = opening ? file && appOfKind(file.kind) : appById(first) ?? homeApp();
  // The tab names the app, and before it what the app shows: the open file, or the page the app says it is on.
  const subject = opening ? file?.name ?? t("workspace.fileUnavailable") : app?.title?.(route, all, t);
  const tabTitle = mustSignIn ? `${t("workspace.signIn")} - Open Workspace` : `${subject ? `${subject} - ` : ""}Open ${appName(app ?? homeApp())}`;
  useEffect(() => { document.title = tabTitle; }, [tabTitle]);

  if (mustSignIn) return <Suspense fallback={<main className="message" role="status"/>}><SignIn methods={who!.methods}/></Suspense>;

  if (!files) return <main className="message" role={error ? "alert" : "status"}>{error ? t(error) : t("workspace.openingYourWorkspace")}</main>;
  if (opening) {
    if (!file) return <main className="message"><h1>{t("workspace.fileUnavailable")}</h1><a href="#/files">{t("workspace.backToFiles")}</a></main>;
    // A file can outlive its app: the catalog keeps it, and it opens again once the app is installed.
    if (!kind) return <main className="message"><h1>{t("workspace.theAppThatOpensThisFile")}</h1><a href="#/files">{t("workspace.backToFiles")}</a></main>;
    const parents = ancestry(all, file);
    const back = parents.length ? filePath(parents[parents.length - 1]) : "#/files";
    const View = kind.View ?? EditorShell;
    return <Suspense fallback={<main className="message" role="status">{kind.editor && t("workspace.loadingEditor")}</main>}>
      <View key={file.id} file={file} files={all} back={back}/>
    </Suspense>;
  }
  const shown = app ?? homeApp();
  return <Suspense fallback={<main className="message" role="status"/>}>
    <shown.Page key={shown.id} app={shown} route={route} files={all}/>
  </Suspense>;
}
