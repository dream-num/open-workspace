import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import type { FileSentRecord } from "@open-workspace/core/file-sending";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import {
  Archive, ArrowDown, ArrowUp, Bell, Check, ChevronDown, ChevronRight, CircleCheck, Clock3, Cloud, CloudUpload, Copy, Download,
  EllipsisVertical, ExternalLink, Eye, FileArchive, FileAudio, FileImage, FileUp, FileVideo, Folder, FolderInput, FolderKanban,
  FolderOpen, FolderPlus, FolderUp, HardDrive, History, House, Info, LayoutGrid, List, Menu as MenuIcon, Pencil, Plus, RotateCcw, Search,
  Settings, ShieldCheck, Star, Trash2, X,
  StarFilled,
  ArrowRight, Link, Lock, UserPlus, Users,
} from "@open-workspace/client-core/ui/icons";
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type FormEvent as ReactFormEvent, type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Overview, useSearchSources } from "./SearchSources";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { CatalogThumbnail, coverMargins } from "@open-workspace/client-core/covers";
import { readPreference, useFileLayout } from "@open-workspace/client-core/home/preferences";
import { Dialog, HelpDialog, PhoneDrawer, SettingsDialog } from "@open-workspace/client-core/home/dialogs";
import { appById, appName, appOfKind, apps, notificationStream, describe, fileKinds, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { DetailsDialog, formatSize, typeLabel } from "@open-workspace/client-core/FileDetails";
import { WorkspaceSearch } from "@open-workspace/client-core/knowledge";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import type { CreationPolicy, LabelDefinition } from "@open-workspace/core/document-management";
import { driveApprovalEvents, type DriveApprovalPolicy } from "@open-workspace/core/drive-approvals";
import { isPdfFile, type SharedDriveStorageStatus } from "@open-workspace/core/drive-ai";
import { emptyFileQuery, fileTypeOf, formatFileQuery, hasFileFilters, matchesFileQuery, nameWordsOf, type FileQuery } from "@open-workspace/core/file-query";
import { portableSnapshot } from "@open-workspace/core/files";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { driveStorageSummaryCapability, formatStorageBytes, type PersonalStorageSummary } from "@open-workspace/core/storage-quota";
import { CONTEXT_MAX_RESOURCES, FILE_RESOURCE } from "@open-workspace/core/surface";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { useSession } from "@open-workspace/client-core/account";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { callCapability, partsRefused } from "@open-workspace/client-core/capabilities";
import { teamDriveEvents, teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { extensionText } from "@open-workspace/core/extensions";
import { messageFallbacks, useLocale, useT, type MessageParams } from "@open-workspace/client-core/i18n";
import { activityCalendar, ancestry, can, formatWhen, isContainer, isDocument, isMine, isTrashed, type Kind, type WorkspaceFile } from "@open-workspace/client-core/model";
import { serverStatus } from "@open-workspace/client-core/server";
import { byName, nameFilter } from "@open-workspace/client-core/names";
import { arrangeNavigation, NAVIGATION_SEPARATOR, navigationGroups, type NavigationEntry } from "@open-workspace/client-core/navigation";
import { composing, limited, limitedInput, NAME_LENGTH, UserText } from "@open-workspace/client-core/text";
import { appPath, download, errorText, FileDialog, filePath, ProductIcon, ShareDialog, type Action, NewMark } from "@open-workspace/client-core/shell";
import { createFile, deleteFile, duplicateFile, filesChanged, filesPlace, markFreshFile, readContent, sharingHere, updateFile } from "@open-workspace/client-core/storage";
import { convertsOnUpload, editorsFor, uploadIcon, uploadTone, viewerFor } from "@open-workspace/client-core/uploads";
import { editUpload } from "./edit-upload";
import { RESUMABLE_ABOVE } from "@open-workspace/drive-contracts/uploads";
import type { MenuEntry, MenuItem, OpenMenu } from "./menus";
import { FileLabelsEditor } from "./FileLabelsEditor";
import { OrgTemplatesModal } from "./OrgTemplatesModal";
import { SharedDriveCover, SharedDrivePicture } from "./drive-cover";
import { FileName } from "./FileName";
import { drivePages, newSharedDriveRoute } from "./pages";
import { uploadInParts } from "./resumable.ts";
import { SearchBox, type SearchChip } from "./SearchBox";
import { presetOf, presetRange, relevance, rememberSearch, searchHref, searchOf, startOfLocalDay, wordsText } from "./search";
import "./drive.css";


/** The views Drive offers to its side navigation; their order and groups are arranged by the interface pack. */
const views = [
  { id: "view:home", page: "", icon: House },
  { id: "view:projects", page: "shared-drives", icon: FolderKanban },
  { id: "view:files", page: "files", icon: FolderOpen },
  { id: "view:shared", page: "shared", icon: Users },
  { id: "view:activity", page: "activity", icon: History },
  { id: "view:recent", page: "recent", icon: Clock3 },
  { id: "view:starred", page: "starred", icon: Star },
  { id: "view:trash", page: "trash", icon: Trash2 },
  { id: "view:storage", page: "storage", icon: Cloud },
] as const;

/** The data type of a drag that carries files of this workspace, as opposed to files from the desktop. */
const DRAG_TYPE = "application/x-open-workspace-files";
/** The small filled triangle the reference product puts on its dropdown buttons. */
const Caret = () => <svg className="dr-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg>;
type T = (id: string, params?: MessageParams) => string;

/* ----------------------------------------------------------------------------------------------------------------
 * Menus. One floating menu is open at a time; it is placed at a point and kept inside the window.
 * ------------------------------------------------------------------------------------------------------------- */

type Item = MenuItem;
type Entry = MenuEntry;
// The menus are built on Base UI, which is loaded apart from the first page; the download starts with it.
const menus = import("./menus");
const FloatingMenu = lazy(() => menus.then((module) => ({ default: module.FloatingMenu })));
const TeamDriveDialog = lazy(() => import("./TeamDrive"));
const PartsRefused = lazy(() => import("@open-workspace/client-core/PartsRefused"));
const ImportWizard = lazy(() => import("@open-workspace/client-core/export-import"));
const FileApprovalModal = lazy(() => import("./FileApprovalModal"));
const FileApprovalsPanel = lazy(() => import("./FileApprovalsPanel").then((m) => ({ default: m.FileApprovalsPanel })));
const FileSpace = lazy(() => import("./FileSpace"));
const FileNotificationDialog = lazy(() => import("@open-workspace/client-core/files/FileNotificationDialog").then((m) => ({ default: m.FileNotificationDialog })));
const PublishToDriveModal = lazy(() => import("./PublishToDriveModal"));
const AdvancedSearch = lazy(() => import("./AdvancedSearch"));
const DateRangeDialog = lazy(() => import("./AdvancedSearch").then((m) => ({ default: m.DateRangeDialog })));

const isTeamDrive = (file: WorkspaceFile) => file.kind === "project" && file.driveId === file.id;
const mayManageDrive = (file: WorkspaceFile) => isTeamDrive(file) && can(file, "canManageAccess");

/* ----------------------------------------------------------------------------------------------------------------
 * Files: icons, type and date filters, sorting
 * ------------------------------------------------------------------------------------------------------------- */

/** What the app that opens a kind of file is called: "Docs" for a document. */
function sourceName(id: string, locale?: Parameters<typeof appName>[1]) {
  const app = appById(id);
  return app ? appName(app, locale) : id;
}

function SentIn({ id }: { id: string }) {
  const t = useT();
  const locale = useLocale();
  const [places, setPlaces] = useState<FileSentRecord[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    callCapability<FileSentRecord[]>("drive.file.sent.list", { id }).then(
      (records) => { if (active) setPlaces(records); },
      (error) => { if (active) setError(errorText(error)); },
    );
    return () => { active = false; };
  }, [id]);
  if (!places.length && !error) return null;
  return <section><h3>{t("drive.sentIn")}</h3>{error && <p role="alert">{error}</p>}
    <ul>{places.map((record) => <li key={JSON.stringify([record.app, record.place, record.by.id])}>
      {sourceName(record.app, locale)} · <bdi>{record.name ?? record.place}</bdi>
    </li>)}</ul>
  </section>;
}

const productName = (kind: Kind) => { const app = appOfKind(kind); return app ? appName(app) : describe(kind).label; };

/** The 16px mark of a file: the product for an editor file, the type for an uploaded one, a folder otherwise. */
function FileMark({ file, size = 16 }: { file: WorkspaceFile; size?: number }) {
  if (isDocument(file.kind)) return <ProductIcon kind={file.kind} size={size}/>;
  if (file.kind === "upload") {
    const Icon = uploadIcon(file);
    return <Icon size={size} className={`dr-mark tone-${uploadTone(file)}`} aria-hidden/>;
  }
  const Icon = file.kind === "project" ? FolderKanban : Folder;
  return <Icon size={size} className="dr-mark dr-mark-folder" filled aria-hidden/>;
}

// The type filter lists the kinds of file the installed apps make, then the media types and folders.
const mediaTypes: Record<string, string> = { image: "drive.type.image", video: "drive.type.video", audio: "drive.type.audio", archive: "drive.type.archive", folder: "drive.type.folder" };
type TypeFilter = string;
const typeFilters = () => [...fileKinds().filter((kind) => kind.creatable !== false).map((kind) => kind.id), ...Object.keys(mediaTypes)];
const typeName = (type: TypeFilter) => mediaTypes[type] ?? describe(type).plural;

// An upload counts as the kind that opens it by default: an uploaded PDF is a PDF and an Excel file a spreadsheet, as
// in the reference product's type filter. The rule is the one drive.file.search applies for programs.
const matchesType = (file: WorkspaceFile, type: TypeFilter) => fileTypeOf(file) === type;

const dateFilters = ["today", "week", "month", "year", "lastYear"] as const;
type DateFilter = (typeof dateFilters)[number];

function dateRange(filter: DateFilter): [number, number] {
  const calendar = activityCalendar();
  if (filter === "today") return [calendar.daysAgo(0), Infinity];
  if (filter === "week") return [calendar.daysAgo(7), Infinity];
  if (filter === "month") return [calendar.daysAgo(30), Infinity];
  return filter === "year" ? [calendar.yearStart(0), Infinity] : [calendar.yearStart(-1), calendar.yearStart(0)];
}

function dateName(filter: DateFilter, t: T) {
  const { year } = activityCalendar();
  return filter === "today" ? t("drive.today") : filter === "week" ? t("drive.last7Days") : filter === "month" ? t("drive.last30Days")
    : t(filter === "year" ? "drive.thisYear" : "drive.lastYear", { year: String(filter === "year" ? year : year - 1) });
}

const sortKeys = { relevance: "drive.search.mostRelevant", name: "drive.column.name", modified: "drive.column.modified", opened: "drive.column.opened" } as const;
type SortKey = keyof typeof sortKeys;

/** Activity grouped the way the reference product groups Recent. */
function groupByDay(files: WorkspaceFile[], time: (file: WorkspaceFile) => number) {
  const calendar = activityCalendar();
  const sections = [
    { label: "workspace.section.today", from: calendar.daysAgo(0) }, { label: "workspace.section.yesterday", from: calendar.daysAgo(1) }, { label: "workspace.section.week", from: calendar.daysAgo(7) },
    { label: "workspace.section.month", from: calendar.daysAgo(30) }, { label: "workspace.section.earlier", from: -Infinity },
  ].map((section) => ({ ...section, files: [] as WorkspaceFile[] }));
  for (const file of files) sections.find((section) => time(file) >= section.from)?.files.push(file);
  return sections.filter((section) => section.files.length);
}

/** Live pooled storage summary from the server, falling back to browser estimate offline. */
function useStorageSummary(files: WorkspaceFile[]) {
  const [summary, setSummary] = useState<PersonalStorageSummary>();
  const [estimate, setEstimate] = useState<{ usage: number; quota: number }>();
  useEffect(() => {
    let live = true;
    if (sharingHere()) {
      void callCapability<PersonalStorageSummary>(driveStorageSummaryCapability.id, {})
        .then((data) => { if (live) setSummary(data); })
        .catch(() => {
          void navigator.storage?.estimate?.().then(({ usage = 0, quota = 0 }) => { if (live) setEstimate({ usage, quota }); }).catch(() => {});
        });
    } else {
      void navigator.storage?.estimate?.().then(({ usage = 0, quota = 0 }) => { if (live) setEstimate({ usage, quota }); }).catch(() => {});
    }
    return () => { live = false; };
  }, [files]);
  return { summary, estimate };
}


/* ----------------------------------------------------------------------------------------------------------------
 * The page
 * ------------------------------------------------------------------------------------------------------------- */

export function Drive({ app, route, files }: AppPageProps) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const locale = useLocale();
  const session = useSession();
  const extensions = session?.extensions ?? [];
  const locales = messageFallbacks(locale);
  const brand = extensions.find(extension => extension.brand)?.brand;
  const routeParts = route.split("?")[0].split("/");
  const page = routeParts[1] === "drive" && routeParts[2] === "folder" ? "folder" : (routeParts[1] ?? "");
  const id = routeParts[1] === "drive" && routeParts[2] === "folder" ? routeParts[3] : routeParts[2];
  const [query, setQuery] = useState("");
  const [driveName, setDriveName] = useState("");
  const [type, setType] = useState<TypeFilter>();
  const [modified, setModified] = useState<DateFilter>();
  const [labelFilter, setLabelFilter] = useState<string>();
  const [labelDefs, setLabelDefs] = useState<LabelDefinition[]>([]);
  const [creationPolicy, setCreationPolicy] = useState<CreationPolicy>();
  const [approvalPolicy, setApprovalPolicy] = useState<DriveApprovalPolicy>();
  const [approvalTarget, setApprovalTarget] = useState<WorkspaceFile>();
  const [notifyTarget, setNotifyTarget] = useState<WorkspaceFile>();
  const [publishTarget, setPublishTarget] = useState<WorkspaceFile>();
  const [detailsKey, setDetailsKey] = useState(0);
  const [orgTemplatesOpen, setOrgTemplatesOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; reverse: boolean }>({ key: "name", reverse: false });
  const [selection, setSelection] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<OpenMenu>();
  const [searchMenuChip, setSearchMenuChip] = useState<SearchChip>();
  const [action, setAction] = useState<Action>();
  const [contentQuery, setContentQuery] = useState<{ text: string; workspace: boolean }>();
  // What the search page found inside files, for the words it was asked (knowledge.search); names are found here.
  const [content, setContent] = useState<{ scope: string; words: string; ids: Set<string> }>();
  const [advanced, setAdvanced] = useState<FileQuery>();
  const [customRange, setCustomRange] = useState<FileQuery>();
  const [details, setDetails] = useState<WorkspaceFile>();
  const [selectedDrive, setManagedDrive] = useState<WorkspaceFile>();
  const [dialog, setDialog] = useState<"settings" | "help">();
  const [notice, setNotice] = useState<{ text: string; undo?: () => Promise<unknown>; actions?: { label: string; testId?: string; run: () => void }[] }>();
  const [copyTarget, setCopyTarget] = useState<{ file: WorkspaceFile; kind: Kind; name: string } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [error, setError] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [suggestions, setSuggestions] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const { phone, view, setView } = useFileLayout();
  useEffect(() => { setNavOpen(false); }, [phone, headerAction]);
  const navButton = useRef<HTMLButtonElement>(null);
  const { summary: storageSummary, estimate } = useStorageSummary(files);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const anchor = useRef<string | undefined>(undefined);

  // A folder or a project page lists what the container holds; both are addressed by the container's ID.
  const inside = page === "folder" || page === "project";
  const here = inside ? files.find((file) => file.id === id && isContainer(file.kind) && !isTrashed(files, file)) : undefined;
  const parents = here ? ancestry(files, here) : [];
  const parentId = here?.id ?? null;
  const project = here ? [...parents, here].find((file) => file.kind === "project") : undefined;
  // One order of names for the whole page: the interface language's collation, digits by value (GLB-047).
  const inNameOrder = byName(locale);
  const projects = files.filter((file) => file.kind === "project" && !isTrashed(files, file)).sort(inNameOrder);
  const trash = page === "trash";
  // The search page keeps what was asked in its address, #/search?q=…, as the reference product does (DS1).
  const asked = searchOf(route);
  const searching = asked !== undefined;
  // Both Trash and an `is:trashed` search show trashed items, which offer Restore and Delete forever instead of open/move.
  const trashedView = trash || Boolean(asked?.trashed);
  const home = page === "" && !searching;
  const driveList = page === "shared-drives" && !searching;
  const driveRoot = here?.kind === "project" && !searching ? here : undefined;
  const linkedDrive = driveRoot && mayManageDrive(driveRoot) && new URLSearchParams(route.split("?")[1]).get("manage") === "members"
    ? driveRoot : undefined;
  const managedDrive = linkedDrive ?? selectedDrive;
  const scope = session?.principal?.workspace && JSON.stringify([session.principal.workspace.id, session.principal.user.id]);
  const sources = useSearchSources(scope);
  const showCounts = Boolean(scope && (driveRoot || driveList) && projects.length);
  const [rosterVersion, setRosterVersion] = useState(0);
  const refreshRoster = () => setRosterVersion(value => value + 1);
  useLiveEvents(showCounts ? [teamDriveEvents.changed.type, "organization.member.*"] : [], refreshRoster, refreshRoster);
  const refreshApprovals = () => {
    filesChanged();
    setDetailsKey((k) => k + 1);
  };
  useLiveEvents(
    sharingHere() ? Object.values(driveApprovalEvents).map((event) => event.type) : [],
    refreshApprovals,
  );
  const [roster, setRoster] = useState<{ files: WorkspaceFile[]; scope: string; counts: Map<string, number> }>();
  useEffect(() => {
    if (!showCounts || !scope) return;
    let current = true;
    callCapability<TeamDrive[]>(teamDriveOperations.list.id, { includeMemberCounts: true }).then(drives => {
      if (current) setRoster({ files, scope, counts: new Map(drives.flatMap(drive =>
        drive.memberCount === undefined ? [] : [[drive.id, drive.memberCount] as const])) });
    }, () => { if (current) setRoster(undefined); });
    return () => { current = false; };
  }, [files, scope, showCounts, rosterVersion]);
  function memberLabel(file: WorkspaceFile) {
    const count = roster && roster.files === files && roster.scope === scope ? roster.counts.get(file.id) : undefined;
    return count === undefined ? undefined : t("drive.teamDrives.peopleCount", { count });
  }
  const rootMembers = driveRoot && memberLabel(driveRoot);
  const [driveStorage, setDriveStorage] = useState<SharedDriveStorageStatus>();
  const activeDriveId = project?.id;
  useEffect(() => {
    if (!activeDriveId || !sharingHere()) {
      setDriveStorage(undefined);
      return;
    }
    let live = true;
    callCapability<SharedDriveStorageStatus>("drive.drive.storage.get", { id: activeDriveId })
      .then((status) => { if (live) setDriveStorage(status); }, () => { if (live) setDriveStorage(undefined); });
    return () => { live = false; };
  }, [activeDriveId, files, scope, rosterVersion]);

  useEffect(() => {
    if (page === "shared" && sharingHere()) filesChanged();
  }, [page]);

  useEffect(() => {
    if (!sharingHere()) return;
    let active = true;
    callCapability<CreationPolicy>("drive.policy.creation.get")
      .then((policy) => { if (active) setCreationPolicy(policy); })
      .catch(() => undefined);
    callCapability<LabelDefinition[]>("drive.label.definition.list", {})
      .then((defs) => { if (active) setLabelDefs(defs); })
      .catch(() => undefined);
    callCapability<DriveApprovalPolicy>("drive.policy.approvals.get")
      .then((policy) => { if (active) setApprovalPolicy(policy); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [scope]);

  const wasSearching = useRef(false);
  useEffect(() => {
    const opened = searchOf(route);
    setQuery(opened ? wordsText(opened) : ""); setDriveName(""); setType(undefined); setModified(undefined); setLabelFilter(undefined); setSelection([]); setMenu(undefined); setSearchMenuChip(undefined); setNavOpen(false);
    if (Boolean(opened) !== wasSearching.current || !opened) setSort({ key: opened ? "relevance" : "name", reverse: false });
    wasSearching.current = Boolean(opened);
    setManagedDrive(undefined);
  }, [route]);
  // The words of a search are looked for inside files too, by the workspace's content search, within what the person
  // may read (AUTH-09). Without a server, or where content search is off, names alone are searched.
  const source = asked?.source;
  const [sourceMatches, setSourceMatches] = useState<{ source: string; scope: string; ids: Set<string> }>();
  useEffect(() => {
    if (!source || !scope) return;
    let active = true;
    const load = async () => {
      const ids = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await callCapability<{ files: { id: string }[]; nextCursor?: string }>("drive.file.search", { source, cursor });
        for (const file of page.files) ids.add(file.id);
        cursor = page.nextCursor;
      } while (cursor && active);
      if (active) setSourceMatches({ source, scope, ids });
    };
    void load().catch((error) => { if (active) { setSourceMatches(undefined); setError(errorText(error)); } });
    return () => { active = false; };
  }, [source, scope, files]);
  const insideWords = asked && scope ? asked.words.join(" ") : "";
  useEffect(() => {
    if (!insideWords || !scope) return;
    let current = true;
    callCapability<KnowledgeSearchPage>("knowledge.search", { query: insideWords, type: FILE_RESOURCE, ranking: "keyword", limit: 50 })
      .then((page) => { if (current) setContent({ scope, words: insideWords, ids: new Set(page.passages.filter((passage) => passage.resource.type === FILE_RESOURCE).map((passage) => passage.resource.id)) }); })
      .catch(() => { if (current) setContent({ scope, words: insideWords, ids: new Set() }); });
    return () => { current = false; };
  }, [insideWords, scope]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), notice.undo || notice.actions?.length ? 6000 : 3300);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // What was refused for a document's protected parts names them, and offers to ask for access to each.
  const [refusedParts, setRefusedParts] = useState<ReturnType<typeof partsRefused>>();
  async function perform(operation: () => Promise<unknown>, message?: string, undo?: () => Promise<unknown>) {
    setError("");
    try { await operation(); if (message) setNotice({ text: message, undo }); } catch (error) {
      const refusedFor = partsRefused(error);
      if (refusedFor) setRefusedParts(refusedFor); else setError(errorText(error));
    }
  }
  const Activity = notificationStream(session?.servicesOff);
  const open = (file: WorkspaceFile) => {
    if (isDocument(file.kind) && file.kind !== "pdf" && !phone) window.open(filePath(file), "_blank", "noopener,noreferrer");
    else window.location.hash = filePath(file);
  };

  /* ---- what is listed ---- */
  const live = files.filter((file) => !isTrashed(files, file));
  // A name is found by the rules of its own language, as the server finds it for programs (GLB-048).
  const askedNames = asked ? nameWordsOf(asked) : "";
  const nameHit = nameFilter(askedNames, locale);
  const titleHit = nameFilter(asked?.title.join(" ") ?? "", locale);
  const contentWords = asked?.words.join(" ") ?? "";
  const foundInside = content?.scope === scope && content?.words === contentWords ? content.ids : undefined;
  // A file is found by its name, or by its content when the words are in it and the title words in its name.
  const found = (file: WorkspaceFile) => nameHit(file.name) || Boolean(contentWords && foundInside?.has(file.id) && titleHit(file.name));
  const matchesDriveName = nameFilter(driveName, locale);
  const range = modified && dateRange(modified);
  const listed = asked ? files.filter((file) => matchesFileQuery(file, asked, { source: sourceMatches && sourceMatches.source === source && sourceMatches.scope === scope && sourceMatches.ids.has(file.id) ? source : undefined, trashed: isTrashed(files, file), startOfDay: startOfLocalDay }) && found(file))
    : (trash ? files.filter((file) => file.trashedAt && !ancestry(files, file).some((parent) => parent.trashedAt)) : live)
    .filter((file) => {
      if (type && !matchesType(file, type)) return false;
      if (labelFilter && !file.labels?.some((entry) => entry.labelId === labelFilter)) return false;
      if (range && !(file.modifiedAt >= range[0] && file.modifiedAt < range[1])) return false;
      if (trash) return true;
      if (page === "shared-drives") return file.kind === "project" && matchesDriveName(file.name);
      // Shared with me holds what others shared on its own, not what is in a folder of theirs one sees.
      if (page === "shared") return Boolean(file.shared);
      if (page === "recent") return Boolean(file.openedAt) && !isContainer(file.kind);
      if (page === "starred") return Boolean(file.starred);
      if (page === "storage") return file.kind === "upload";
      if (page === "") return !isContainer(file.kind);
      // Projects have their own page, and what others shared has Shared with me; My files lists the rest at the top level.
      return file.parentId === parentId && (inside || file.kind !== "project" && !file.shared);
    });
  const activity = (file: WorkspaceFile) => Math.max(file.openedAt ?? 0, file.modifiedAt);
  const fixedOrder = home ? (left: WorkspaceFile, right: WorkspaceFile) => activity(right) - activity(left)
    : page === "recent" && !searching ? (left: WorkspaceFile, right: WorkspaceFile) => (right.openedAt ?? 0) - (left.openedAt ?? 0)
      : trash ? (left: WorkspaceFile, right: WorkspaceFile) => (right.trashedAt ?? 0) - (left.trashedAt ?? 0)
        : page === "storage" && !searching ? (left: WorkspaceFile, right: WorkspaceFile) => (right.size ?? 0) - (left.size ?? 0) : undefined;
  const rank = (file: WorkspaceFile) => relevance(file.name, askedNames, nameHit(file.name), locale);
  const chosen = sort.key === "name" ? inNameOrder
    : sort.key === "relevance" ? (left: WorkspaceFile, right: WorkspaceFile) => rank(right) - rank(left) || activity(right) - activity(left) || inNameOrder(left, right)
    : (left: WorkspaceFile, right: WorkspaceFile) => (sort.key === "opened" ? (right.openedAt ?? 0) - (left.openedAt ?? 0) : right.modifiedAt - left.modifiedAt) || inNameOrder(left, right);
  const displayed = [...listed].sort(fixedOrder ?? ((left, right) =>
    Number(isContainer(right.kind)) - Number(isContainer(left.kind)) || (sort.reverse ? -1 : 1) * chosen(left, right)));
  // Use the grid's actual columns so the first two rows stay full as the panel resizes.
  const homeGrid = useRef<HTMLDivElement>(null);
  const [columnsShown, setColumnsShown] = useState(2);
  const measureGrid = home && suggestions && !showAll && !phone && view === "grid" && displayed.length > 4;
  useLayoutEffect(() => {
    const grid = homeGrid.current;
    if (!measureGrid || !grid) return;
    const measure = () => setColumnsShown(getComputedStyle(grid).gridTemplateColumns.split(" ").length);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [measureGrid]);
  const limit = phone ? 14 : view === "list" ? 10 : columnsShown * 2;
  const shown = home && !showAll ? displayed.slice(0, limit) : displayed;
  const containers = fixedOrder ? [] : shown.filter((file) => isContainer(file.kind));
  const plain = fixedOrder ? shown : shown.filter((file) => !isContainer(file.kind));
  const order = [...containers, ...plain];
  const picked = order.filter((file) => selection.includes(file.id));
  const sortable = !fixedOrder;
  // What the person may do here, as the server said for each file: inside a folder, adding needs its editors' access.
  const mayAdd = !here || can(here, "canCreateChild");
  const principal = session?.principal;
  const nativeSelection = !trashedView && selection.length > 0 && selection.length === picked.length &&
    selection.length <= CONTEXT_MAX_RESOURCES && picked.every(file => file.kind === "doc" || file.kind === "smartdoc");
  const documentIds = nativeSelection ? selection : undefined;
  const multipleDocuments = !trashedView && selection.length > 1;
  const singlePicked = !trashedView && selection.length === 1 && picked.length === 1 ? picked[0] : undefined;
  const singlePdf = singlePicked && isPdfFile(singlePicked) ? singlePicked : undefined;
  const singleFolder = singlePicked && (singlePicked.kind === "folder" || singlePicked.kind === "project") ? singlePicked : undefined;
  const singleOtherFile = singlePicked && !nativeSelection && !singlePdf && !singleFolder ? singlePicked : undefined;
  const workspace = principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  useEffect(() => {
    if (trashedView) return;
    if (documentIds || multipleDocuments) {
      const resources = (documentIds ?? []).map(id => ({ workspace, type: FILE_RESOURCE, id }));
      return provideSurface(() => ({
        moduleId: "drive", surfaceId: "drive:selection", providerId: providerId("drive", multipleDocuments ? "documents" : "document"), resources,
        contentRefs: resources.map(resource => ({ resource, ...capability("office.doc.read", { id: resource.id }, "the selected document") })),
        viewState: { folderId: parentId, folderName: here?.name ?? "", fileIds: picked.filter((f) => f.kind !== "project").map((f) => f.id) },
      }), "editor");
    }
    if (singlePdf) {
      const resource = { workspace, type: FILE_RESOURCE, id: singlePdf.id };
      return provideSurface(() => ({
        moduleId: "drive", surfaceId: "drive:selection", providerId: providerId("drive", "pdf"), resources: [resource],
        contentRefs: [{ resource, ...capability("drive.pdf.read", { id: singlePdf.id }, "the selected PDF") }],
        viewState: {
          pdf: { id: singlePdf.id, name: singlePdf.name, kind: singlePdf.kind, mediaType: singlePdf.mediaType },
          folderId: parentId, folderName: here?.name ?? "", fileIds: [singlePdf.id],
        },
      }), "editor");
    }
    if (singleFolder) {
      const resource = { workspace, type: FILE_RESOURCE, id: singleFolder.id };
      return provideSurface(() => ({
        moduleId: "drive", surfaceId: "drive:selection", providerId: providerId("drive", "folder"), resources: [resource],
        contentRefs: [],
        viewState: { folder: { id: singleFolder.id, name: singleFolder.name }, folderId: singleFolder.id, folderName: singleFolder.name },
      }), "editor");
    }
    if (singleOtherFile) {
      const resource = { workspace, type: FILE_RESOURCE, id: singleOtherFile.id };
      const contentRef = singleOtherFile.kind === "sheet"
        ? capability("office.sheet.read", { id: singleOtherFile.id }, "the selected file")
        : singleOtherFile.kind === "slide"
          ? capability("office.slide.read", { id: singleOtherFile.id }, "the selected file")
          : capability("drive.file.read", { id: singleOtherFile.id }, "the selected file");
      return provideSurface(() => ({
        moduleId: "drive", surfaceId: "drive:selection", providerId: providerId("drive", "file"), resources: [resource],
        contentRefs: [{ resource, ...contentRef }],
        viewState: {
          file: { id: singleOtherFile.id, name: singleOtherFile.name, kind: singleOtherFile.kind },
          folderId: parentId, folderName: here?.name ?? "", fileIds: [singleOtherFile.id],
        },
      }), "editor");
    }
    const resources = here ? [{ workspace, type: FILE_RESOURCE, id: here.id }] : [];
    return provideSurface(() => ({
      moduleId: "drive", surfaceId: "drive:workspace", providerId: providerId("drive", "workspace"), resources,
      contentRefs: [],
      viewState: { folderId: parentId, folderName: here?.name ?? "" },
    }), "editor");
  }, [trashedView, documentIds, multipleDocuments, singlePdf, singleFolder, singleOtherFile, workspace, parentId, here?.id, here?.name]);
  const mayCreateDrive = session === null ? !sharingHere()
    : principal?.workspace && principal.workspace.role !== "guest" && principal.scopes.includes("write");
  useEffect(() => {
    if (route !== newSharedDriveRoute || session === undefined) return;
    // Consume the intent so closing or refreshing the list never reopens the dialog.
    window.location.replace("#/shared-drives");
    if (mayCreateDrive) setAction({ type: "project" });
  }, [route, session, mayCreateDrive]);
  const all = (targets: WorkspaceFile[], what: Parameters<typeof can>[1]) => targets.length > 0 && targets.every((file) => can(file, what));
  const notAllowed = t("drive.askForAccess");
  const [sharing, setSharing] = useState<string>();
  const copyLink = (file: WorkspaceFile) => perform(async () => { await navigator.clipboard.writeText(`${window.location.origin}/d/${file.id}`); }, t("drive.linkCopied"));

  /* ---- operations ---- */
  function create(kind: Kind) {
    return perform(async () => {
      const file = await createFile(kind, parentId, { name: t(describe(kind).title) });
      markFreshFile(file.id);
      open(file);
    });
  }
  async function upload(uploads: File[], paths?: Map<File, string[]>): Promise<WorkspaceFile[]> {
    // Converting needs the workspace server when the file opens, so without it the files are kept as they are.
    const convert = readPreference("convert-uploads") === "on" && uploads.some((blob) => convertsOnUpload(blob.name))
      && Boolean((await serverStatus(true))?.ok);
    const folders = new Map<string, string | null>([["", parentId]]);
    const created: WorkspaceFile[] = [];
    for (const blob of uploads) {
      // A folder upload recreates the folders of the files' relative paths under the current location.
      let location = "";
      for (const segment of paths?.get(blob) ?? []) {
        const next = `${location}/${segment}`;
        if (!folders.has(next)) folders.set(next, (await createFile("folder", folders.get(location)!, { name: segment })).id);
        location = next;
      }
      const target = folders.get(location)!;
      const editor = convert ? convertsOnUpload(blob.name) : undefined;
      const viewer = editor ? undefined : viewerFor({ name: blob.name, mediaType: blob.type });
      // The pictures are drawn by a module of their own, loaded only when something is uploaded.
      const pictures = viewer === "image" || viewer === "video" ? await import("@open-workspace/client-core/thumbnails") : undefined;
      const preview = viewer === "image" ? await pictures?.imageThumbnail(blob) : viewer === "video" ? await pictures?.videoThumbnail(blob) : undefined;
      const name = editor ? blob.name.replace(/\.[^.]+$/, "") || blob.name : blob.name;
      // A large file goes to the server in parts, which go on where they stopped when the connection drops (K4).
      if (sharingHere() && blob.size > RESUMABLE_ABOVE) {
        const progress = (key: "drive.uploading" | "drive.uploadGoesOn") => (sent: number, total: number) =>
          setNotice({ text: t(key, { name: blob.name, sent: formatSize(sent), total: formatSize(total) }) });
        const uploaded = await uploadInParts(blob, {
          name, parentId: target, mediaType: blob.type || undefined, preview,
          ...(editor ? { kind: editor, importName: blob.name } : {}),
          onProgress: progress("drive.uploading"), onRetry: progress("drive.uploadGoesOn"),
        });
        created.push(uploaded);
        filesChanged();
      } else if (editor) created.push(await createFile(editor, target, { name, blob, importName: blob.name }));
      else created.push(await createFile("upload", target, { name: blob.name, blob, preview }));
    }
    return created;
  }
  function receive(list: FileList | null, folder = false) {
    const uploadDisabled = creationPolicy
      ? (!creationPolicy.allowFileCreation ? creationPolicy.reason : creationPolicy.disabledKinds.upload)
      : undefined;
    if (uploadDisabled) { setError(uploadDisabled); return; }
    const uploads = Array.from(list ?? []).filter((file) => !file.name.startsWith("."));
    if (!uploads.length) return;
    const paths = folder ? new Map(uploads.map((file) => [file, file.webkitRelativePath.split("/").slice(0, -1)])) : undefined;
    void perform(async () => {
      const created = await upload(uploads, paths);
      if (uploads.length === 1 && created.length === 1) {
        const uploaded = created[0];
        const editors = uploaded.kind === "upload" ? editorsFor(uploaded) : [];
        if (editors.length > 0) {
          setNotice({
            text: t("drive.uploadToast.originalKept", { name: uploaded.name }),
            actions: [
              { label: t("drive.uploadToast.preview"), testId: "drive-upload-toast-preview", run: () => open(uploaded) },
              { label: t("drive.uploadToast.editCopy"), testId: "drive-upload-toast-edit", run: () => requestCopy(uploaded, editors[0]) },
            ],
          });
          return;
        }
      }
      setNotice({ text: uploads.length === 1 ? t("drive.fileUploaded") : t("drive.filesUploaded", { count: uploads.length }) });
    });
  }
  function requestCopy(file: WorkspaceFile, kind: Kind) {
    setCopyError("");
    setCopyTarget({ file, kind, name: file.name.replace(/\.[^.]+$/, "") || file.name });
  }
  async function submitCopy(event: ReactFormEvent) {
    event.preventDefault();
    if (!copyTarget || copyBusy) return;
    const copyName = limited(copyTarget.name.trim(), NAME_LENGTH);
    if (!copyName) return;
    setCopyBusy(true);
    setCopyError("");
    try {
      if (!(await serverStatus(true))?.ok) throw new Error(t("drive.startTheWorkspaceServerPnpmServe"));
      const copy = await editUpload(copyTarget.file, copyTarget.kind, copyName);
      setCopyTarget(null);
      open(copy);
    } catch (err) {
      setCopyError(errorText(err));
    } finally {
      setCopyBusy(false);
    }
  }
  function save(file: WorkspaceFile) {
    return perform(async () => {
      const content = await readContent(file.id);
      if (content instanceof Blob) download(content, file.importName ?? file.name);
      else if (content === undefined) throw new Error(t("drive.thisFileHasNoSavedContent"));
      // An editor file leaves Drive as its Univer snapshot, the format File › Download offers in the editor.
      else download(new Blob([portableSnapshot(file.kind, file.name, content)],
        { type: "application/json" }), `${file.name}.univer.json`);
    });
  }
  function moveToTrash(targets: WorkspaceFile[]) {
    const at = Date.now();
    setSelection([]);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { trashedAt: at }); },
      targets.length === 1 ? t(isContainer(targets[0].kind) ? "drive.folderMovedToTrash" : "drive.fileMovedToTrash")
        : t("drive.itemsMovedToTrash", { count: targets.length }),
      async () => { for (const file of targets) await updateFile(file.id, { trashedAt: undefined }); });
  }
  function restore(targets: WorkspaceFile[]) {
    setSelection([]);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { trashedAt: undefined }); },
      targets.length === 1 ? t("drive.fileRestored") : t("drive.itemsRestored", { count: targets.length }));
  }
  function star(targets: WorkspaceFile[]) {
    const starred = !targets.every((file) => file.starred);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { starred }); },
      t(starred ? "drive.addedToStarred" : "drive.removedFromStarred"));
  }
  const moving = useRef<WorkspaceFile[]>([]);
  async function submit(value: string) {
    if (!action) return;
    if (action.type === "folder") {
      await createFile("folder", parentId, { name: value });
      setNotice({ text: t("drive.folderCreated") });
    } else if (action.type === "project") {
      open(await createFile("project", null, { name: value }));
      setNotice({ text: t("drive.projectCreated") });
    } else if (action.type === "name") {
      await updateFile(action.file.id, { name: value });
    } else if (action.type === "move") {
      for (const file of moving.current) await updateFile(file.id, { parentId: value || null });
      setSelection([]);
      setNotice({ text: moving.current.length === 1 ? t("drive.fileMoved") : t("drive.itemsMoved", { count: moving.current.length }) });
    } else if (action.type === "purge") {
      for (const file of action.files) await deleteFile(file.id);
      setSelection([]);
      setNotice({ text: action.files.length === 1 ? t("drive.fileDeleted") : t("drive.itemsDeletedForever", { count: action.files.length }) });
    }
  }
  const startMove = (targets: WorkspaceFile[]) => { moving.current = targets; setAction({ type: "move", files: targets }); };

  /* ---- dragging files onto a folder, a project or a place in the side column ---- */
  const [dropOn, setDropOn] = useState<string>();
  /** Makes an element accept dragged files and move them into `destination`; `null` is the top of My files. */
  const dropTarget = (key: string, destination: string | null) => ({
    onDragOver: (event: ReactDragEvent) => {
      if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      if (dropOn !== key) setDropOn(key);
    },
    onDragLeave: () => setDropOn((current) => current === key ? undefined : current),
    onDrop: (event: ReactDragEvent) => {
      const ids: string[] = JSON.parse(event.dataTransfer.getData(DRAG_TYPE) || "[]");
      event.preventDefault();
      event.stopPropagation();
      setDropOn(undefined);
      // A project stays at the top level, and dropping something where it already is does nothing. Moving needs a
      // manager's access to what moves and an editor's to where it goes.
      const target = destination ? files.find((file) => file.id === destination) : undefined;
      if (target && !can(target, "canCreateChild")) { setError(notAllowed); return; }
      const moved = files.filter((file) => ids.includes(file.id) && file.id !== destination && file.kind !== "project" && file.parentId !== destination && can(file, "canMove"));
      if (!moved.length) return;
      setSelection([]);
      const origins = new Map(moved.map((file) => [file.id, file.parentId]));
      void perform(async () => { for (const file of moved) await updateFile(file.id, { parentId: destination }); },
        moved.length === 1 ? t("drive.fileMoved") : t("drive.itemsMoved", { count: moved.length }),
        async () => { for (const file of moved) await updateFile(file.id, { parentId: origins.get(file.id) ?? null }); });
    },
  });

  /* ---- menus ---- */
  function fileEntries(targets: WorkspaceFile[]): Entry[] {
    const [file] = targets;
    const one = targets.length === 1;
    const denied = (allowed: boolean) => allowed ? {} : { disabled: true, title: notAllowed };
    if (trashedView) return [
      { id: "restore", label: t("drive.restore"), icon: <RotateCcw size={20}/>, ...denied(all(targets, "canTrash")), run: () => restore(targets) },
      { id: "purge", label: t("drive.deleteForever"), icon: <Trash2 size={20}/>, ...denied(all(targets, "canDelete")), run: () => setAction({ type: "purge", files: targets }) },
    ];
    const editors = one && file.kind === "upload" ? editorsFor(file) : [];
    const movable = targets.filter((target) => target.kind !== "project" && can(target, "canMove"));
    const server = sharingHere();
    return [
      ...(one ? [isContainer(file.kind)
        ? { id: "open", label: t("drive.open"), icon: <Folder size={20}/>, run: () => open(file) }
        : { id: "open", label: t("drive.openWith"), icon: <ExternalLink size={20}/>, children: [
          { id: "open.default", label: file.kind === "upload" ? (editors.length > 0 ? t("drive.preview.openOriginal") : t("drive.preview")) : t(productName(file.kind)),
            icon: isDocument(file.kind) ? <ProductIcon kind={file.kind} size={20}/> : <Eye size={20}/>, run: () => open(file) },
          ...editors.map((kind) => ({ id: `open.${kind}`, label: t("drive.preview.editAsCopy", { app: t(productName(kind)) }), icon: <ProductIcon kind={kind} size={20}/>,
            run: () => requestCopy(file, kind) })),
          "separator" as const,
          { id: "open.tab", label: t("drive.openInNewTab"), icon: <ExternalLink size={20}/>, run: () => { window.open(filePath(file), "_blank", "noopener"); } },
        ] satisfies Entry[] }, "separator" as const] : []),
      // A protected file opens only in an approved browser: this one asks for approval on the account's security page.
      ...(one && file.protected ? [{ id: "approve-browser", label: t("drive.askForThisBrowser"), icon: <Lock size={20}/>, run: () => perform(async () => {
        const explained = await callCapability<{ protection?: { places: { type: string; id: string }[] } }>("drive.access.explain", { id: file.id });
        const places = explained.protection?.places ?? [];
        window.location.hash = `#/security?protect=${places.map((place) => `${place.type}:${place.id}`).join(",")}`;
      }, "") }, "separator" as const] : []),
      ...(one && !isContainer(file.kind) ? [{ id: "download", label: t("drive.download"), icon: <Download size={20}/>, ...denied(can(file, "canDownload")), run: () => save(file) }] : []),
      ...(one ? [{ id: "rename", label: t("drive.rename"), icon: <Pencil size={20}/>, ...denied(can(file, "canEdit")), run: () => setAction({ type: "name", file }) }] : []),
      ...(one && !isContainer(file.kind) ? [{ id: "copy", label: t("drive.makeACopy"), icon: <Copy size={20}/>, ...denied(can(file, "canDuplicate")),
        run: () => perform(() => duplicateFile(file.id, t("drive.copyOf", { name: file.name })), t("drive.fileCopied")) }] : []),
      ...(one && !isContainer(file.kind) ? extensions.flatMap(extension => (extension.fileActions ?? [])
        .filter(action => action.allowedKinds.includes(file.kind))
        .map(action => ({ id: action.id, label: extensionText(action.label, locales), icon: <Copy size={20}/>,
          ...denied(can(file, "canDuplicate")), run: () => perform(async () => { await callCapability(action.id, { id: file.id }); filesChanged(); }, t("drive.fileCopied")) }))) : []),
      "separator",
      ...(one && mayManageDrive(file) ? [{ id: "manage-drive", label: t("drive.teamDrives.manage"), icon: <Users size={20}/>,
        run: () => setManagedDrive(file) }] : []),
      // A project root has Drive members; individual files and folders still have file sharing.
      ...(one ? [{ id: "share", label: t("drive.share"), icon: <UserPlus size={20}/>, children: [
        ...(!isTeamDrive(file) ? [{ id: "share.people", label: t("drive.share"), icon: <UserPlus size={20}/>,
          ...(server ? {} : { disabled: true, title: t("drive.sharingNeedsTheServer") }), run: () => setSharing(file.id) }] : []),
        { id: "share.link", label: t("drive.copyLink"), icon: <Link size={20}/>, run: () => copyLink(file) },
      ] satisfies Entry[] }] : []),
      { id: "organize", label: t("drive.organize"), icon: <FolderInput size={20}/>, children: [
        { id: "move", label: t("drive.move"), icon: <FolderInput size={20}/>, disabled: !movable.length,
          title: movable.length ? undefined : targets.some((target) => target.kind !== "project") ? notAllowed : t("drive.aProjectStaysAtTheTop"), run: () => startMove(movable) },
        { id: "star", label: t(targets.every((target) => target.starred) ? "drive.removeFromStarred" : "drive.addToStarred"), icon: <Star size={20}/>,
          run: () => star(targets) },
      ] },
      ...(one ? [{ id: "details", label: t(isContainer(file.kind) ? "drive.folderInformation" : "drive.fileInformation"), icon: <Info size={20}/>,
        run: () => setDetails(file) },
      ...(sharingHere() && !isContainer(file.kind) && !file.source ? [
        ...(!isTrashed(files, file) ? [{
          id: "publish-to-drive",
          label: t("drive.publish.action"),
          icon: <CloudUpload size={20}/>,
          run: () => setPublishTarget(file),
        }] : []),
        {
          id: "request-approval",
          label: t("drive.approvals.requestAction"),
          icon: <ShieldCheck size={20}/>,
          ...(!can(file, "canEdit")
            ? { disabled: true, title: notAllowed }
            : approvalPolicy?.requestAllowed === false
              ? { disabled: true, title: approvalPolicy.requestReason ?? t("drive.approvals.requestDisabled") }
              : {}),
          run: () => setApprovalTarget(file),
        },
        {
          id: "versions",
          label: t("drive.approvals.versionsMenu"),
          icon: <History size={20}/>,
          run: () => setDetails(file),
        },
      ] : []),
      ...(sharingHere() && labelDefs.length > 0 ? [{ id: "labels", label: t("drive.labels.menu"), icon: <Info size={20}/>,
        run: () => setDetails(file) }] : []),
      ...(sharingHere() && !isContainer(file.kind) ? [{ id: "notifications", label: t("drive.notificationSettings"), icon: <Bell size={20}/>,
        run: () => setNotifyTarget(file) }] : []),
      { id: "offline", label: t("drive.makeAvailableOffline"), icon: <CircleCheck size={20}/>, disabled: true,
        title: t(filesPlace().note) }] : []),
      "separator",
      { id: "trash", label: t("drive.moveToTrash"), icon: <Trash2 size={20}/>, shortcut: "Delete", ...denied(all(targets, "canTrash")), run: () => moveToTrash(targets) },
    ];
  }
  const creationRefusal = (kind: string) => {
    if (!creationPolicy) return undefined;
    if (!creationPolicy.allowFileCreation) return creationPolicy.reason ?? t("drive.creationDisabled");
    return creationPolicy.disabledKinds[kind];
  };
  const newEntries = (): Entry[] => {
    const folderReason = creationRefusal("folder");
    const uploadReason = creationRefusal("upload");
    const orgTemplateReason = creationPolicy && !creationPolicy.allowFileCreation ? (creationPolicy.reason ?? t("drive.creationDisabled")) : undefined;
    const offered: (NavigationEntry & { item: Item })[] = [
      { id: "action:folder", type: "action", item: { id: "folder", label: t("drive.newFolder"), icon: <FolderPlus size={20}/>, ...(folderReason ? { disabled: true, title: folderReason } : {}), run: () => setAction({ type: "folder" }) } },
      { id: "action:upload", type: "action", item: { id: "upload", label: t("drive.fileUpload"), icon: <FileUp size={20}/>, ...(uploadReason ? { disabled: true, title: uploadReason } : {}), run: () => fileInput.current?.click() } },
      { id: "action:upload-folder", type: "action", item: { id: "upload-folder", label: t("drive.folderUpload"), icon: <FolderUp size={20}/>, ...(uploadReason || folderReason ? { disabled: true, title: uploadReason || folderReason } : {}), run: () => folderInput.current?.click() } },
      ...(sharingHere() ? [{ id: "action:org-templates", type: "action" as const, item: { id: "org-templates", label: t("drive.orgTemplates.fromTemplate"), icon: <LayoutGrid size={20}/>, ...(orgTemplateReason ? { disabled: true, title: orgTemplateReason } : {}), run: () => setOrgTemplatesOpen(true) } }] : []),
      ...(sharingHere() && principal?.workspace?.role !== "guest" ? [{ id: "action:import-tools", type: "action" as const, item: { id: "import-tools", label: t("drive.importFromTools"), icon: <Archive size={20}/>, run: () => setImportOpen(true) } }] : []),
      ...(mayCreateDrive ? [{ id: "action:project", type: "action" as const, item: { id: "project", label: t("drive.newProject"), icon: <FolderKanban size={20}/>, run: () => setAction({ type: "project" }) } }] : []),
      ...fileKinds().filter((kind) => kind.creatable !== false).map(({ id }) => {
        const reason = creationRefusal(id);
        return {
          id: `kind:${id}`, type: "kind" as const,
          item: { id, label: t(productName(id)), icon: <ProductIcon kind={id} size={20}/>, ...(reason ? { disabled: true, title: reason } : {}), run: () => create(id) },
        };
      }),
    ];
    return arrangeNavigation("create", offered).map((entry): Entry => entry === NAVIGATION_SEPARATOR ? "separator" : entry.item);
  };
  const driveTitleMenu = (file: WorkspaceFile): Entry[] => {
    const actions = fileEntries([file]).filter((entry): entry is Item =>
      entry !== "separator" && ["rename", "details", "trash"].includes(entry.id));
    return mayManageDrive(file)
      ? [{ id: "members", label: t("drive.teamDrives.manageMembers"), icon: <Users size={20}/>, run: () => setManagedDrive(file) }, ...actions]
      : actions;
  };
  const below = (event: ReactMouseEvent, entries: Entry[], label: string, wide = false) => {
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ x: box.left, y: box.bottom + 2, entries, label, wide });
  };

  /* ---- selection ---- */
  // On a touch screen a tap opens, as it does in the reference product's mobile layout.
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  function pick(event: ReactMouseEvent, file: WorkspaceFile) {
    if ((event.target as HTMLElement).closest("button")) return;
    if ((phone || coarse) && !trashedView) return open(file);
    if (event.metaKey || event.ctrlKey) {
      setSelection(selection.includes(file.id) ? selection.filter((entry) => entry !== file.id) : [...selection, file.id]);
    } else if (event.shiftKey && anchor.current) {
      const ids = order.map((entry) => entry.id);
      const [from, to] = [ids.indexOf(anchor.current), ids.indexOf(file.id)].sort((left, right) => left - right);
      setSelection(ids.slice(Math.max(0, from), to + 1));
      return;
    } else setSelection([file.id]);
    anchor.current = file.id;
  }
  function contextMenu(event: ReactMouseEvent, file: WorkspaceFile) {
    event.preventDefault();
    const targets = selection.includes(file.id) ? picked : [file];
    if (!selection.includes(file.id)) { setSelection([file.id]); anchor.current = file.id; }
    setMenu({ x: event.clientX, y: event.clientY, entries: fileEntries(targets), label: t("drive.actions"), wide: true });
  }
  function itemKeys(event: ReactKeyboardEvent, file: WorkspaceFile) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" && !trashedView) open(file);
    else if (event.key === " ") { event.preventDefault(); setSelection(selection.includes(file.id) ? selection.filter((entry) => entry !== file.id) : [...selection, file.id]); }
    else if (event.key.startsWith("Arrow")) {
      const items = Array.from(document.querySelectorAll<HTMLElement>(".dr-item"));
      const next = items[items.indexOf(event.currentTarget as HTMLElement) + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1)];
      if (next) { event.preventDefault(); next.focus(); }
    }
  }
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      // Keys pressed while an input method composes are the input method's: no shortcut runs on them.
      if (composing(event)) return;
      const typing = (event.target as HTMLElement).closest?.("input, textarea, select, dialog, [contenteditable]");
      if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        search.current?.focus();
      } else if (typing || menu) return;
      else if (event.key === "Escape") setSelection([]);
      else if ((event.key === "Delete" || event.key === "Backspace") && picked.length && !trashedView) {
        if (all(picked, "canTrash")) void moveToTrash(picked); else setError(notAllowed);
      }
      else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a" && order.length) { event.preventDefault(); setSelection(order.map((file) => file.id)); }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });

  /* ---- pieces ---- */
  const more = (file: WorkspaceFile) => <button type="button" className="dr-more" aria-label={t("drive.actionsFor", { name: file.name })}
    title={t("drive.moreActions")} aria-haspopup="menu" onClick={(event) => {
      if (!selection.includes(file.id)) setSelection([file.id]);
      below(event, fileEntries(selection.includes(file.id) ? picked : [file]), t("drive.actions"), true);
    }}><EllipsisVertical size={18}/></button>;
  const itemProps = (file: WorkspaceFile) => ({
    "aria-selected": selection.includes(file.id), "aria-label": file.name, "aria-description": file.firstDaySample ? t("drive.firstDaySample") : undefined, tabIndex: 0, "data-kind": file.kind,
    onClick: (event: ReactMouseEvent) => pick(event, file),
    onDoubleClick: (event: ReactMouseEvent) => { if (!(event.target as HTMLElement).closest("button") && !trashedView) open(file); },
    onContextMenu: (event: ReactMouseEvent) => contextMenu(event, file),
    onKeyDown: (event: ReactKeyboardEvent) => itemKeys(event, file),
    // Dragging an item carries the whole selection when the item is part of it.
    draggable: !trashedView && can(file, "canMove"),
    onDragStart: (event: ReactDragEvent) => {
      const dragged = selection.includes(file.id) ? picked : [file];
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(dragged.map((entry) => entry.id)));
      event.dataTransfer.effectAllowed = "move";
    },
    ...(isContainer(file.kind) && !trashedView && can(file, "canCreateChild") ? dropTarget(file.id, file.id) : {}),
    "data-drop": dropOn === file.id || undefined,
  });
  /** A protected file's mark (EN2): its content opens only in an approved browser, and no cover of it is drawn here. */
  const shield = (file: WorkspaceFile) => file.protected ? <Lock size={14} className="dr-protected" role="img" aria-label={t("drive.protected")}/> : null;
  const lockBadge = (file: WorkspaceFile) => file.lock?.locked
    ? <span className="dr-lock-badge" title={file.lock.note ?? t(file.lock.lockReason === "approved" ? "drive.approvals.lockReason.approved" : file.lock.lockReason === "pending_approval" ? "drive.approvals.lockReason.pending" : "drive.approvals.lockReason.manual")}>
      <Lock size={14} aria-hidden/>{t("drive.approvals.lockedBadge")}
    </span>
    : null;
  const sample = (file: WorkspaceFile) => file.firstDaySample && <small>{t("drive.firstDaySample")}</small>;
  const labelBadges = (file: WorkspaceFile) => file.labels?.length
    ? file.labels.map((entry) => <span key={entry.labelId} className={`dr-label-chip dr-label-${entry.color ?? "gray"}`}><UserText>{entry.labelName}</UserText></span>)
    : null;
  const aiDisclosureBadge = (file: WorkspaceFile) => file.aiDisclosure?.containsAiGenerated
    ? <span className="dr-ai-badge" data-testid="drive-ai-disclosure-badge" title={t("drive.aiDisclosure.means")}>{t("drive.aiDisclosure.containsAi")}</span>
    : null;
  const reason = (file: WorkspaceFile) => `${t((file.openedAt ?? 0) >= file.modifiedAt ? "drive.youOpened" : "drive.youModified")} • ${formatWhen(activity(file), locale)}`;
  /** Where a suggestion or search result is, with the mark of its folder or drive. */
  const place = (file: WorkspaceFile) => {
    const parent = ancestry(files, file).at(-1);
    if (isTrashed(files, file)) return <><Trash2 size={18} aria-hidden/><span>{t("drive.page.trash")}</span></>;
    if (parent) return <>{parent.kind === "project" ? <FolderKanban size={18} aria-hidden/> : <Folder size={18} filled aria-hidden/>}<span><UserText>{parent.name}</UserText></span></>;
    if (file.kind === "project") return <><FolderKanban size={18} aria-hidden/><span>{t("drive.page.projects")}</span></>;
    return file.shared ? <><Users size={18} aria-hidden/><span>{t("drive.page.shared")}</span></> : <><HardDrive size={18} aria-hidden/><span>{t("drive.myFiles")}</span></>;
  };
  const owner = (file: WorkspaceFile) => isMine(file) ? t("drive.me") : file.owner?.name ?? t("drive.someoneElse");
  const me = principal?.user ?? { id: "local-user", name: t("drive.me") };
  const uploadGlyph = (file: WorkspaceFile) => <span className="dr-card-glyph" title={typeLabel(file, t)}>
    <FileMark file={file} size={64}/>
  </span>;

  const tile = (file: WorkspaceFile) => <div key={file.id} role="gridcell" className="dr-item dr-tile" {...itemProps(file)}>
    <FileMark file={file} size={24}/><strong title={file.name}><UserText>{file.name}</UserText></strong>{aiDisclosureBadge(file)}{shield(file)}
    {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("drive.starred")}/>}{more(file)}
  </div>;
  const card = (file: WorkspaceFile) => <div key={file.id} role="gridcell" className={`dr-item dr-card ${home ? "with-reason" : ""}`}
    aria-describedby={home ? `dr-foot-${file.id}` : undefined} {...itemProps(file)}>
    <div className="dr-card-head"><FileMark file={file}/><FileName file={file}/>
      {sample(file)}{aiDisclosureBadge(file)}{lockBadge(file)}{labelBadges(file)}{shield(file)}
      {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("drive.starred")}/>}{more(file)}</div>
    <div className={`dr-card-thumb ${coverMargins(file) ? "padded" : ""} ${file.kind === "project" ? "dr-drive-thumb" : ""}`}>
      {file.kind === "project" ? <SharedDriveCover file={file}/>
        : driveList && !isDocument(file.kind) ? uploadGlyph(file)
        : <CatalogThumbnail file={file}>{isDocument(file.kind)
          ? <span className="dr-card-glyph"><FileMark file={file} size={40}/></span>
          : uploadGlyph(file)}</CatalogThumbnail>}
    </div>
    {home && <div id={`dr-foot-${file.id}`} className="dr-card-foot"><PersonChip id={me.id} name={me.name} picture={me.picture} size={24} avatarOnly defer embedded/><span>{reason(file)}</span></div>}
  </div>;
  const columns = driveList ? ["drive.column.name", "drive.teamDrives.members"] : home ? ["drive.column.name", "drive.column.reason", "drive.column.owner", "drive.column.location"]
    // Search results say where each file is, as the reference product's do: a file found is a file to go to.
    : searching ? ["drive.column.name", "drive.column.modified", "drive.column.owner", "drive.column.location"]
    : page === "storage" && !searching ? ["drive.column.name", "drive.column.storageUsed"]
      : trash ? ["drive.column.name", "drive.column.owner", "drive.column.trashed", "drive.column.size"] : ["drive.column.name", "drive.column.owner", page === "recent" ? "drive.column.opened" : "drive.column.modified", "drive.column.size"];
  const row = (file: WorkspaceFile) => <tr key={file.id} role="row" className="dr-item dr-row" {...itemProps(file)}>
    <td><span className="dr-row-name">{driveList ? <SharedDrivePicture file={file}/> : <FileMark file={file}/>}<FileName file={file}/>{sample(file)}{aiDisclosureBadge(file)}{lockBadge(file)}{labelBadges(file)}{shield(file)}
      {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("drive.starred")}/>}</span></td>
    {driveList ? <td>{memberLabel(file) ?? "—"}</td> : home ? <><td>{reason(file)}</td>
      <td><span className="dr-row-place"><PersonChip id={isMine(file) ? me.id : file.owner?.id} name={owner(file)} size={24}/></span></td>
      <td><span className="dr-row-place">{place(file)}</span></td></>
      : searching ? <><td>{formatWhen(file.modifiedAt, locale)}</td><td>{owner(file)}</td>
        <td><span className="dr-row-place">{place(file)}</span></td></>
      : page === "storage" && !searching ? <td>{formatSize(file.size ?? 0)}</td>
        : <><td>{owner(file)}</td>
          <td>{formatWhen((trash ? file.trashedAt : page === "recent" ? file.openedAt : undefined) ?? file.modifiedAt, locale)}</td>
          <td>{file.kind === "upload" ? formatSize(file.size ?? 0) : "—"}</td></>}
    <td className="dr-row-actions">
      {!trashedView && !driveList && <>{sharingHere() && <button type="button" className="dr-quick" aria-label={t("drive.share")} title={t("drive.share")}
        onClick={() => setSharing(file.id)}><UserPlus size={18}/></button>}
        <button type="button" className="dr-quick" aria-label={t("drive.rename")} title={can(file, "canEdit") ? t("drive.rename") : notAllowed}
          disabled={!can(file, "canEdit")} onClick={() => setAction({ type: "name", file })}><Pencil size={18}/></button>
        <button type="button" className="dr-quick" aria-label={t(file.starred ? "drive.removeFromStarred" : "drive.addToStarred")}
          title={t(file.starred ? "drive.removeFromStarred" : "drive.addToStarred")} onClick={() => void star([file])}>{file.starred ? <StarFilled size={18}/> : <Star size={18}/>}</button></>}
      {more(file)}</td>
  </tr>;
  const sortLabel = t(sortKeys[sort.key]);
  // Names read A to Z and dates newest first until the direction is reversed.
  const ascending = sort.key === "name" ? !sort.reverse : sort.reverse;
  const Direction = ascending ? ArrowUp : ArrowDown;
  const sortMenu = (event: ReactMouseEvent) => below(event, (Object.keys(sortKeys) as SortKey[])
    // Most relevant orders search results; the time a file was opened orders the other pages.
    .filter((key) => searching ? key !== "opened" : key !== "relevance").map((key) => (
      { id: key, label: t(sortKeys[key]), checked: sort.key === key, run: () => setSort({ key, reverse: false }) })), t("drive.sort"));
  const list = (entries: WorkspaceFile[], head = true) => <table className={driveList ? "dr-list dr-drives-list" : searching ? "dr-list dr-search-list" : home ? "dr-list dr-home-list" : "dr-list"} role="grid" aria-multiselectable>
    {head && <thead><tr>{columns.map((column, index) => <th key={column} scope="col">
      {sortable && index === 0 ? <span className="dr-sort"><button type="button" onClick={sortMenu} aria-haspopup="menu">{sortLabel}</button>
        <button type="button" className="dr-sort-direction" aria-label={t("drive.reverseSortDirection")} title={t("drive.reverseSortDirection")}
          onClick={() => setSort({ ...sort, reverse: !sort.reverse })}><Direction size={18}/></button></span> : t(column)}
    </th>)}<th scope="col"><span className="sr-only">{t("drive.actions")}</span></th></tr></thead>}
    <tbody>{entries.map(row)}</tbody>
  </table>;
  const grid = (entries: WorkspaceFile[]) => {
    const folders = driveList ? [] : entries.filter((file) => isContainer(file.kind));
    const rest = driveList ? entries : entries.filter((file) => !isContainer(file.kind));
    return <div role="grid" aria-multiselectable className="dr-grid-wrap">
      {folders.length > 0 && <div role="row" className="dr-grid dr-tiles">{folders.map(tile)}</div>}
      {rest.length > 0 && <div role="row" className="dr-grid" ref={home ? homeGrid : undefined}>{rest.map(card)}</div>}
    </div>;
  };
  // Storage is a table of sizes in either layout, as it is in the reference product.
  const body = (entries: WorkspaceFile[], head = true) => view === "list" || page === "storage" && !searching ? list(entries, head) : grid(entries);
  const viewToggle = <div className="dr-view" role="radiogroup" aria-label={t("drive.fileLayout")}>
    {(["list", "grid"] as const).map((mode) => <button key={mode} type="button" role="radio" aria-checked={view === mode}
      aria-label={t(mode === "list" ? "drive.listLayout" : "drive.gridLayout")} title={t(mode === "list" ? "drive.listLayout" : "drive.gridLayout")}
      onClick={() => setView(mode)}>{view === mode && <Check size={18}/>}{mode === "list" ? <List size={18}/> : <LayoutGrid size={16}/>}</button>)}
  </div>;
  const chip = (label: string, active: string | undefined, entries: Entry[], clear: () => void) =>
    <span className={`dr-chip ${active ? "active" : ""}`}>
      <button type="button" aria-haspopup="menu" onClick={(event) => below(event, entries, label)}>{active ?? label}{!active && <Caret/>}</button>
      {active && <button type="button" className="dr-chip-clear" aria-label={t("drive.clearFilter", { name: label })} onClick={clear}><X size={16}/></button>}
    </span>;
  const typeIcon = (entry: string) => entry === "folder" ? <Folder size={20} filled/> : entry === "image" ? <FileImage size={20} className="dr-mark tone-media"/>
    : entry === "video" ? <FileVideo size={20} className="dr-mark tone-media"/> : entry === "audio" ? <FileAudio size={20} className="dr-mark tone-media"/>
      : entry === "archive" ? <FileArchive size={20} className="dr-mark tone-plain"/> : <ProductIcon kind={entry} size={20}/>;
  const typeEntriesFor = (current: string | undefined, choose: (type: string) => void) => typeFilters().map((entry): Item => (
    { id: entry, label: t(typeName(entry)), checked: current === entry, icon: typeIcon(entry), run: () => choose(entry) }));
  const typeEntries = typeEntriesFor(type, setType);
  const dateEntries = dateFilters.map((entry): Item => ({ id: entry, label: dateName(entry, t), checked: modified === entry, run: () => setModified(entry) }));
  const labelEntries = labelDefs.map((entry): Item => ({ id: entry.id, label: entry.name, checked: labelFilter === entry.id, run: () => setLabelFilter(entry.id) }));
  const activeLabelName = labelFilter ? labelDefs.find((entry) => entry.id === labelFilter)?.name : undefined;

  /* ---- search (DS1): the query is in the address, and every chip writes a new one ---- */
  const go = (query: FileQuery) => { window.location.hash = searchHref(query); };
  const runSearch = (query: FileQuery) => {
    // Replaying the current address does not fire a hash change.
    setQuery(wordsText(query));
    rememberSearch(scope ?? "local", formatFileQuery(query));
    go(query);
  };
  // The people whose files the person sees, to filter by owner: from the catalog, without the person.
  const owners = [...new Map(files.filter((file) => file.owner && !file.owner.me && file.owner.name)
    .map((file) => [file.owner!.id, { id: file.owner!.id, name: file.owner!.name! }])).values()].sort((left, right) => inNameOrder(left, right));
  const ownerName = (id: string) => owners.find((entry) => entry.id === id)?.name ?? id;
  const peopleEntries = (query: FileQuery, apply: (query: FileQuery) => void): Entry[] => [
    { id: "me", label: t("drive.search.ownedByMe"), checked: query.owner === "me" && !query.notOwner, run: () => apply({ ...query, owner: "me", notOwner: undefined }) },
    { id: "-me", label: t("drive.search.notOwnedByMe"), checked: query.owner === "me" && Boolean(query.notOwner), run: () => apply({ ...query, owner: "me", notOwner: true }) },
    ...owners.length ? ["separator" as const] : [],
    ...owners.map((entry): Item => ({ id: entry.id, label: entry.name, checked: query.owner === entry.id && !query.notOwner, run: () => apply({ ...query, owner: entry.id, notOwner: undefined }) })),
  ];
  const peopleName = (query: FileQuery) => !query.owner ? undefined : query.owner === "me" ? t(query.notOwner ? "drive.search.notOwnedByMe" : "drive.search.ownedByMe")
    : t(query.notOwner ? "drive.search.notOwnedBy" : "drive.search.ownedBy", { name: ownerName(query.owner) });
  const modifiedEntries = (query: FileQuery, apply: (query: FileQuery) => void, onCustom?: () => void): Entry[] => {
    const preset = presetOf(query);
    return [
      ...dateFilters.map((entry): Item => ({ id: entry, label: dateName(entry, t), checked: preset === entry, run: () => apply({ ...query, after: undefined, before: undefined, ...presetRange(entry) }) })),
      { id: "custom", label: t("drive.search.customRange"), checked: preset === "custom", run: () => { onCustom?.(); setCustomRange(query); } },
    ];
  };
  const modifiedName = (query: FileQuery) => {
    const preset = presetOf(query);
    return !preset ? undefined : preset !== "custom" ? dateName(preset, t)
      : query.after && query.before ? t("drive.search.between", { after: query.after, before: query.before })
        : query.after ? t("drive.search.afterDay", { day: query.after }) : t("drive.search.beforeDay", { day: query.before ?? "" });
  };
  const places = ["my-files", "shared-with-me", "shared-drives", "starred", "trashed"] as const;
  const placeNames = { "my-files": "drive.myFiles", "shared-with-me": "drive.page.shared", "shared-drives": "drive.page.projects", starred: "drive.starred", trashed: "drive.page.trash" } as const;
  const placeOf = (query: FileQuery) => query.trashed ? "trashed" : query.starred ? "starred" : query.location;
  const locationEntries = (query: FileQuery): Entry[] => [
    { id: "anywhere", label: t("drive.search.anywhereInDrive"), checked: !placeOf(query), run: () => go({ ...query, location: undefined, starred: undefined, trashed: undefined }) },
    ...places.map((entry): Item => ({ id: entry, label: t(placeNames[entry]), checked: placeOf(query) === entry,
      run: () => go({ ...query, location: entry === "starred" || entry === "trashed" ? undefined : entry, starred: entry === "starred" || undefined, trashed: entry === "trashed" || undefined }) })),
  ];
  function searchChip(event: ReactMouseEvent, which: SearchChip, base: FileQuery, close: () => void) {
    const box = event.currentTarget.getBoundingClientRect();
    const pick = (next: FileQuery) => { close(); runSearch(next); };
    const entries = which === "type" ? typeEntriesFor(base.type, (entry) => pick({ ...base, type: entry }))
      : which === "people" ? peopleEntries(base, pick) : modifiedEntries(base, pick, close);
    setSearchMenuChip(which);
    setMenu({ x: box.left, y: box.bottom + 2, entries, label: t(which === "type" ? "drive.type" : which === "people" ? "drive.search.people" : "drive.modified") });
  }
  const titleOnly = Boolean(asked && asked.title.length && !asked.words.length);
  const sourceChip = (query: FileQuery) => chip(t("drive.search.source"), query.source && sourceName(query.source, locale),
    ["chat", "mail", "copilot", "meet", "calendar", "projects"].filter((id) => appById(id)).map((id): Item => ({
      id, label: sourceName(id, locale), checked: query.source === id, run: () => go({ ...query, source: id }),
    })), () => go({ ...query, source: undefined }));
  const searchChips = asked && <div className="dr-chips dr-search-chips" role="group" aria-label={t("drive.search.filters")}>
    {chip(t("drive.type"), asked.type && t(typeName(asked.type)), typeEntriesFor(asked.type, (entry) => go({ ...asked, type: entry })), () => go({ ...asked, type: undefined }))}
    {chip(t("drive.search.people"), peopleName(asked), peopleEntries(asked, go), () => go({ ...asked, owner: undefined, notOwner: undefined }))}
    {chip(t("drive.modified"), modifiedName(asked), modifiedEntries(asked, go), () => go({ ...asked, after: undefined, before: undefined }))}
    {sourceChip(asked)}
    {chip(t("drive.search.location"), placeOf(asked) && t(placeNames[placeOf(asked)!]), locationEntries(asked), () => go({ ...asked, location: undefined, starred: undefined, trashed: undefined }))}
    <button type="button" className={`dr-chip dr-chip-toggle ${titleOnly ? "active" : ""}`} aria-pressed={titleOnly} disabled={!asked.words.length && !asked.title.length}
      onClick={() => go(titleOnly ? { ...asked, words: [...asked.words, ...asked.title], title: [] } : { ...asked, title: [...asked.title, ...asked.words], words: [] })}>
      {titleOnly && <Check size={18}/>}{t("drive.search.titleOnly")}</button>
    {labelDefs.length > 0 && chip(t("drive.labels.filter"), asked.label && (labelDefs.find((entry) => entry.id === asked.label)?.name ?? asked.label),
      labelDefs.map((entry): Item => ({ id: entry.id, label: entry.name, checked: asked.label === entry.id, run: () => go({ ...asked, label: entry.id }) })), () => go({ ...asked, label: undefined }))}
    {hasFileFilters(asked) && <button type="button" className="dr-text dr-clear-filters" onClick={() => go({ ...emptyFileQuery(), words: asked.words, title: asked.title })}>
      {t("drive.search.clearFilters")}</button>}
  </div>;

  const pageName = drivePages[page as keyof typeof drivePages];
  const title = searching ? t("drive.searchResults") : home ? t("drive.welcomeToDrive") : here ? here.name : t(pageName ?? "drive.myFiles");
  const missing = inside && !here;
  const usage = storageSummary
    ? t("drive.storageUsed", { used: formatStorageBytes(storageSummary.usedBytes), quota: formatStorageBytes(storageSummary.effectiveQuotaBytes) })
    : estimate && t("drive.storageUsed", { used: formatSize(estimate.usage), quota: formatSize(estimate.quota) });
  const storageBarPct = storageSummary
    ? Math.min(100, Math.max(storageSummary.usedBytes > 0 ? 1 : 0, storageSummary.percentUsed))
    : estimate
      ? Math.min(100, Math.max(estimate.quota ? estimate.usage / estimate.quota * 100 : 0, 1))
      : 0;
  const storageStatus = storageSummary?.status ?? "ok";
  const emptyText = !searching && page === "shared-drives" && driveName.trim() ? t("drive.teamDrives.noMatching") : searching || type || modified || labelFilter ? t("drive.noMatchingFiles") : trash ? t("drive.trashIsEmpty") : page === "shared-drives" ? t("drive.noProjectsYet")
    : page === "shared" ? t("drive.nothingSharedWithYou")
    : page === "recent" ? t("drive.noRecentFiles") : page === "starred" ? t("drive.noStarredFiles") : page === "storage" ? t("drive.noUploadedFiles")
      : t("drive.noFilesHereYet");
  const emptyHint = searching || type || modified || labelFilter || (page === "shared-drives" && driveName.trim()) ? "" : trash ? t("drive.itemsMovedToTheTrashAppear")
    : page === "shared-drives" ? t("drive.aProjectKeepsTheFilesOf")
      : page === "shared" ? t(sharingHere() ? "drive.filesOthersShareAppearHere" : "drive.sharingNeedsTheServer")
      : page === "recent" || page === "storage" ? "" : page === "starred" ? t("drive.addAStarToTheFiles")
        : t("drive.dropFilesHereOrUseThe");

  function closeDrawer() {
    setNavOpen(false);
    navButton.current?.focus();
  }
  function showNew(event: ReactMouseEvent) {
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ x: box.left, y: headerAction && !phone ? box.bottom + 4 : box.top - 1, entries: newEntries(), label: t("drive.new"), wide: true });
  }

  // What Drive's side navigation offers; the installed interface pack decides order and grouping (navigation.ts).
  const officeApps = apps().filter((entry) => !entry.home && entry.service === "office" && entry.state !== "planned" && !turnedOff(entry, session?.servicesOff));
  const sideEntries: (NavigationEntry & { node: ReactNode })[] = [
    ...views.filter(view => view.page !== "activity" || Activity).map(({ id, page: target, icon: Icon }) => {
      const current = !searching && (page === target && !inside || target === "files" && inside && !project);
      const tree = target === "shared-drives" && projects.length > 0;
      return {
        id, type: "view" as const,
        node: <>
          <div className="dr-nav-item">
            {/* The expander sits over the left edge of the link, as the tree arrows of the reference product do. */}
            {tree && <button type="button" className="dr-expander" aria-label={t(collapsed ? "drive.expand" : "drive.collapse")}
              aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><ChevronRight size={14} className="ow-mirror"/></button>}
            <a href={`#/${target}`} aria-current={current ? "page" : undefined}
              {...(target === "files" ? dropTarget("files", null) : {})} data-drop={target === "files" && dropOn === "files" || undefined}>
              <i/><Icon size={20} filled={current}/><span>{t(drivePages[target])}</span></a>
          </div>
          {target === "shared-drives" && !collapsed && projects.map((entry) => <a key={entry.id} className="dr-nav-sub" href={filePath(entry)}
            aria-current={project?.id === entry.id ? "page" : undefined} title={entry.name}
            {...dropTarget(`nav:${entry.id}`, entry.id)} data-drop={dropOn === `nav:${entry.id}` || undefined}>
            <i/><FolderKanban size={20} filled={project?.id === entry.id}/><span><UserText>{entry.name}</UserText></span></a>)}
        </>,
      };
    }),
    ...officeApps.map((entry) => {
      const Icon = entry.icon;
      return {
        id: `app:${entry.id}`, type: "app" as const, group: "files", makesFiles: true,
        node: <a href={appPath(entry)}><i/><Icon size={20}/><span>{appName(entry)}</span></a>,
      };
    }),
    ...extensions.flatMap((extension) => (extension.navigation ?? []).map((link, index) => ({
      id: `link:${extension.id}:${index}`, type: "link" as const, group: extension.id,
      node: <a href={link.href}><i/><Link size={20}/><span>{extensionText(link.label, locales)}</span></a>,
    }))),
  ];

  const sidebar = <aside className="dr-side">
      {!phone && !headerAction && <button type="button" className="dr-new" aria-haspopup="menu" disabled={!mayAdd} title={mayAdd ? undefined : notAllowed} onClick={showNew}>
        <NewMark size={24}/><span>{t("drive.new")}</span></button>}
      <nav aria-label={t("drive.drive")} onClick={(event) => { if (navOpen && (event.target as HTMLElement).closest("a")) closeDrawer(); }}>
        {navigationGroups(arrangeNavigation("files", sideEntries)).map((group, index) => group.length ? <div key={index} className="dr-nav-group">
          {group.map((entry) => <Fragment key={entry.id}>{entry.node}</Fragment>)}
        </div> : null)}
      </nav>
      {(storageSummary || estimate) && <a className={`dr-storage dr-storage-${storageStatus}`} href="#/storage">
        <span className="dr-meter"><i className={storageStatus !== "ok" ? `dr-meter-${storageStatus}` : undefined} style={{ width: `${storageBarPct}%` }}/></span>
        <span>{usage}</span>
      </a>}
    </aside>;

  const sidebarAction = !phone && headerAction ? (
    <IconButton
      icon={Plus}
      size="sm"
      label={t("drive.new")}
      title={mayAdd ? t("drive.new") : notAllowed}
      aria-haspopup="menu"
      disabled={!mayAdd}
      onClick={showNew}
      data-testid="drive-sidebar-new"
    />
  ) : undefined;

  return <PageSurface
    mode="workspace"
    app={app}
    title={brand ? extensionText(brand, locales) : t("drive.drive")}
    className={`dr ${navOpen ? "nav-open" : ""}`}
    rootRef={root}
    barLeading={<button ref={navButton} type="button" className="dr-icon dr-nav-toggle" aria-label={t("drive.mainMenu")} title={t("drive.mainMenu")} aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><MenuIcon size={24}/></button>}
    barSearch={<SearchBox key={scope ?? "local"} value={query} onChange={setQuery} inputRef={search} files={live} locale={locale} scope={scope ?? "local"} current={asked}
      owners={owners} mark={(file) => <FileMark file={file} size={20}/>} owner={owner} onSearch={runSearch} onOpen={open} openChip={searchMenuChip} onChip={searchChip}
      sources={sources} onWorkspace={text => setContentQuery({ text, workspace: true })}
      onAdvanced={(base) => setAdvanced(base)}/>}
    barActions={<button type="button" className="dr-icon" aria-label={t("drive.settings")} title={t("drive.settings")} onClick={() => setDialog("settings")}><Settings size={24}/></button>}
    helpExtras={{ label: t("drive.help"), action: t("drive.quickGuide"), open: () => setDialog("help") }}
    sidebarAction={sidebarAction}
    sidebar={!phone ? sidebar : undefined}
    chrome={{
      barClassName: "dr-bar",
      barEndClassName: "dr-bar-end",
      logoClassName: "dr-logo",
      logoHref: "#/",
      logoLabel: t("drive.drive"),
      logoText: brand ? extensionText(brand, locales) : t("drive.drive"),
      appPanels: "before",
    }}
    overlays={<>
      {phone && <PhoneDrawer open={navOpen} onClose={closeDrawer}>{sidebar}</PhoneDrawer>}
      {phone && <button type="button" className="dr-new dr-phone-new" aria-haspopup="menu" disabled={!mayAdd} title={mayAdd ? undefined : notAllowed} onClick={showNew}>
        <NewMark size={24}/><span>{t("drive.new")}</span></button>}
      {!phone && navOpen && <div className="dr-scrim" onClick={() => setNavOpen(false)}/>}
    </>}
  >
    <main className={`dr-panel ${dropping ? "dropping" : ""}`}
      onDragOver={(event) => { if (!trashedView && mayAdd && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDropping(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropping(false); }}
      onDrop={(event) => { if (trashedView || !mayAdd) return; event.preventDefault(); setDropping(false); receive(event.dataTransfer.files); }}
      onClick={(event) => { if (!(event.target as HTMLElement).closest(".dr-item, button, a, input, .dr-menu-layer")) setSelection([]); }}>
      {page === "activity" && !searching && Activity ? <Activity title={t("drive.page.activity")} appId="drive" since={activityCalendar().daysAgo(30)}/> : <>
      <div className={driveRoot ? "dr-head dr-drive-head" : "dr-head"}>
        {driveRoot ? <>
          <SharedDrivePicture file={driveRoot}/>
          <div className="dr-drive-title">
            <h1><button type="button" aria-haspopup="menu" onClick={event => below(event, driveTitleMenu(driveRoot), driveRoot.name)}>
              <span><UserText>{driveRoot.name}</UserText></span><ChevronDown size={18}/></button></h1>
            <div className="dr-drive-meta">
              {rootMembers && <button type="button" className="dr-member-link" onClick={() => setManagedDrive(driveRoot)}>{rootMembers}</button>}
              {driveStorage && driveStorage.driveId === driveRoot.id && <span className={`dr-drive-quota dr-drive-quota-${driveStorage.status}`} role="status">
                {driveStorage.limitBytes !== null
                  ? t("drive.teamDrives.storageWithLimit", {
                    used: formatStorageBytes(driveStorage.usedBytes),
                    limit: formatStorageBytes(driveStorage.limitBytes),
                    items: String(driveStorage.itemCount),
                  })
                  : t("drive.teamDrives.storageSummary", {
                    used: formatStorageBytes(driveStorage.usedBytes),
                    items: String(driveStorage.itemCount),
                  })}
              </span>}
            </div>
          </div>
          {mayManageDrive(driveRoot) && <button type="button" className="dr-manage-members" onClick={() => setManagedDrive(driveRoot)}>
            {t("drive.teamDrives.manageMembers")}</button>}
        </> : here && !searching ? <nav className="dr-crumbs" aria-label={t("drive.folder")}>
          <a href={project ? "#/shared-drives" : "#/files"} {...(project ? {} : dropTarget("crumb:root", null))}
            data-drop={dropOn === "crumb:root" || undefined}>{t(project ? "drive.projects" : "drive.myFiles")}</a>
          {parents.map((parent) => <Fragment key={parent.id}><ChevronRight size={24} className="ow-mirror"/>
            <a href={filePath(parent)} {...dropTarget(`crumb:${parent.id}`, parent.id)} data-drop={dropOn === `crumb:${parent.id}` || undefined}><UserText>{parent.name}</UserText></a></Fragment>)}
          <ChevronRight size={24} className="ow-mirror"/><h1><UserText>{here.name}</UserText></h1>
        </nav> : <h1><UserText>{title}</UserText></h1>}
        {/* Words found inside files across the workspace, with answers from them: the reference product's AI overview. */}
        {asked && scope && (asked.words.length > 0 || asked.title.length > 0) && <button type="button" className="dr-ask-pill"
          onClick={() => setContentQuery({ text: nameWordsOf(asked), workspace: false })}>{t("drive.search.workspaceContent")}</button>}
        {!home && !missing && page !== "storage" && viewToggle}
      </div>

      {insideWords && sources.answerReady && sources.enabled.includes("drive") && <Overview key={JSON.stringify([scope, insideWords, sources.enabled])}
        question={insideWords} modules={sources.enabled} files={files}/>}

      {driveStorage && driveStorage.driveId === project?.id && driveStorage.status !== "ok" && (
        <div className={`dr-quota-banner dr-quota-${driveStorage.status}`} role="alert">
          <div className="dr-quota-text">
            <strong>{t(`drive.teamDrives.quotaAlert.${driveStorage.status}`)}</strong>
            <span>{driveStorage.remediation ?? t("drive.storage.alertRemediation")}</span>
          </div>
          <div className="dr-quota-links">
            <a href="#/trash">{t("drive.page.trash")}</a>
          </div>
        </div>
      )}

      {storageSummary && storageSummary.status !== "ok" && !(driveStorage && driveStorage.driveId === project?.id && driveStorage.status !== "ok") && (
        <div className={`dr-quota-banner dr-quota-${storageSummary.status}`} role="alert">
          <div className="dr-quota-text">
            <strong>{t(`drive.storage.alert.${storageSummary.status}`)}</strong>
            <span>{storageSummary.remediation ?? t("drive.storage.alertRemediation")}</span>
          </div>
          <div className="dr-quota-links">
            <a href="#/storage">{t("drive.storage.viewStorage")}</a>
            <a href="#/trash">{t("drive.page.trash")}</a>
          </div>
        </div>
      )}

      {error && <p className="dr-error" role="alert">{error}<button type="button" aria-label={t("drive.dismissError")} onClick={() => setError("")}><X size={18}/></button></p>}

      {!missing && (picked.length > 0 ? <div className="dr-selection" role="toolbar" aria-label={t("drive.actions")}>
        <button type="button" aria-label={t("drive.clearSelection")} title={t("drive.clearSelection")} onClick={() => setSelection([])}><X size={20}/></button>
        <span>{t("drive.selected", { count: picked.length })}</span>
        {trashedView ? <>
          <button type="button" aria-label={t("drive.restore")} title={t("drive.restore")} onClick={() => void restore(picked)}><RotateCcw size={20}/></button>
          <button type="button" aria-label={t("drive.deleteForever")} title={t("drive.deleteForever")} onClick={() => setAction({ type: "purge", files: picked })}><Trash2 size={20}/></button>
        </> : <>
          {picked.length === 1 && sharingHere() && !isTeamDrive(picked[0]) && <button type="button" aria-label={t("drive.share")} title={t("drive.share")} onClick={() => setSharing(picked[0].id)}><UserPlus size={20}/></button>}
          {picked.length === 1 && mayManageDrive(picked[0]) && <button type="button" aria-label={t("drive.teamDrives.manage")} title={t("drive.teamDrives.manage")}
            onClick={() => setManagedDrive(picked[0])}><Users size={20}/></button>}
          {picked.length === 1 && !isContainer(picked[0].kind) && <button type="button" aria-label={t("drive.download")} title={can(picked[0], "canDownload") ? t("drive.download") : notAllowed}
            disabled={!can(picked[0], "canDownload")} onClick={() => void save(picked[0])}><Download size={20}/></button>}
          {picked.some((file) => file.kind !== "project") && <button type="button" aria-label={t("drive.move")} title={all(picked.filter((file) => file.kind !== "project"), "canMove") ? t("drive.move") : notAllowed}
            disabled={!all(picked.filter((file) => file.kind !== "project"), "canMove")} onClick={() => startMove(picked.filter((file) => file.kind !== "project"))}><FolderInput size={20}/></button>}
          <button type="button" aria-label={t("drive.moveToTrash")} title={all(picked, "canTrash") ? t("drive.moveToTrash") : notAllowed} disabled={!all(picked, "canTrash")}
            onClick={() => void moveToTrash(picked)}><Trash2 size={20}/></button>
          <button type="button" aria-label={t("drive.moreActions")} title={t("drive.moreActions")} aria-haspopup="menu"
            onClick={(event) => below(event, fileEntries(picked), t("drive.actions"), true)}><EllipsisVertical size={20}/></button>
        </>}
      </div> : home ? <div className="dr-section">
        <button type="button" className="dr-section-toggle" aria-expanded={suggestions} onClick={() => setSuggestions(!suggestions)}>
          <ChevronDown size={20}/>{t("drive.suggestedFiles")}</button>
        {viewToggle}
      </div> : page === "shared-drives" && !searching ? <div className="dr-chips">
        <input type="search" className="dr-drive-name" aria-label={t("drive.filterDrivesByName")} placeholder={t("drive.filterDrivesByName")}
          value={driveName} onChange={event => { setDriveName(event.target.value); setSelection([]); }}/>
      </div> : searching ? searchChips : page === "storage" ? null : <div className="dr-chips dr-project-actions">
        {sharingHere() && sourceChip(emptyFileQuery())}
        {chip(t("drive.type"), type && t(typeName(type)), typeEntries, () => setType(undefined))}
        {chip(t("drive.modified"), modified && dateName(modified, t), dateEntries, () => setModified(undefined))}
        {labelDefs.length > 0 && chip(t("drive.labels.filter"), activeLabelName, labelEntries, () => setLabelFilter(undefined))}
      </div>)}

      <div className="dr-content">
        {page === "storage" && !searching && (storageSummary ? <div className="dr-usage">
          <p><strong>{formatStorageBytes(storageSummary.usedBytes)}</strong> {t("drive.ofQuotaUsed", { quota: formatStorageBytes(storageSummary.effectiveQuotaBytes) })}</p>
          <span className="dr-meter"><i className={storageStatus !== "ok" ? `dr-meter-${storageStatus}` : undefined} style={{ width: `${Math.min(100, Math.max(storageSummary.usedBytes > 0 ? 1 : 0, storageSummary.percentUsed))}%` }}/></span>
          <div className="dr-storage-apps">
            <span>{t("drive.storage.appDrive", { size: formatStorageBytes(storageSummary.byApp.drive) })}</span>
            <span>{t("drive.storage.appMail", { size: formatStorageBytes(storageSummary.byApp.mail) })}</span>
            <span>{t("drive.storage.appChat", { size: formatStorageBytes(storageSummary.byApp.chat) })}</span>
            <span>{t("drive.storage.appMeet", { size: formatStorageBytes(storageSummary.byApp.meet) })}</span>
          </div>
          <small>
            {t("drive.storage.poolSummary", {
              used: formatStorageBytes(storageSummary.orgPool.usedBytes),
              total: formatStorageBytes(storageSummary.orgPool.totalBytes),
              seats: String(storageSummary.orgPool.licensedSeats),
            })}
          </small>
        </div> : estimate && <div className="dr-usage">
          <p><strong>{formatSize(estimate.usage)}</strong> {t("drive.ofQuotaUsed", { quota: formatSize(estimate.quota) })}</p>
          <span className="dr-meter"><i style={{ width: `${Math.min(100, Math.max(estimate.quota ? estimate.usage / estimate.quota * 100 : 0, .5))}%` }}/></span>
          <small>{t("drive.filesAreStoredInThisBrowser")}</small>
        </div>)}
        {trash && !missing && files.some((file) => file.trashedAt) && <div className="dr-banner">
          <span>{t("drive.itemsStayInTheTrashUntil")}</span>
          <button type="button" onClick={() => setAction({ type: "purge", files: files.filter((file) => file.trashedAt && !ancestry(files, file).some((parent) => parent.trashedAt)) })}>{t("drive.emptyTrash")}</button>
        </div>}
        {missing ? <div className="dr-empty"><Folder size={48}/><strong>{t(page === "project" ? "drive.projectUnavailable" : "drive.folderUnavailable")}</strong>
          <a href={page === "project" ? "#/shared-drives" : "#/files"}>{t(page === "project" ? "drive.backToProjects" : "drive.backToFiles")}</a></div>
          : order.length === 0 ? <div className={page === "shared-drives" && !searching ? "dr-empty dr-empty-drives" : "dr-empty"}>
            {trash ? <Trash2 size={48}/> : page === "shared-drives" && !searching ? <FolderKanban aria-hidden size={200}/>
              : page === "shared" ? <Users size={48}/> : <Folder size={48}/>}
            <strong>{emptyText}</strong>{emptyHint && <p>{emptyHint}</p>}
            {(searching || type || modified || labelFilter) && <button type="button" className="dr-text" onClick={() => {
              if (searching) { window.location.hash = "#/"; return; }
              setQuery(""); setType(undefined); setModified(undefined); setLabelFilter(undefined);
            }}>{t("drive.clearSearch")}</button>}
          </div>
            : home ? (suggestions ? <>{body(order)}{displayed.length > order.length && <button type="button" className="dr-text" onClick={() => setShowAll(true)}>{t("drive.viewMore")}</button>}</> : null)
              : page === "recent" && !searching ? groupByDay(order, (file) => file.openedAt ?? 0).map((section, index) => <section key={section.label} aria-label={t(section.label)}>
                <h2 className="dr-group">{t(section.label)}</h2>{body(section.files, index === 0)}</section>)
                : <>
                  {view === "grid" && sortable && <div className="dr-sort dr-sort-grid"><button type="button" onClick={sortMenu} aria-haspopup="menu">{sortLabel}</button>
                    <button type="button" className="dr-sort-direction" aria-label={t("drive.reverseSortDirection")} title={t("drive.reverseSortDirection")}
                      onClick={() => setSort({ ...sort, reverse: !sort.reverse })}><Direction size={18}/></button></div>}
                  {body(order)}
                </>}
      </div>
      </>}
      {dropping && <div className="dr-drop" aria-hidden><FileUp size={24}/>{t("drive.dropFilesToUploadThemHere")}</div>}
    </main>

    <input ref={fileInput} type="file" multiple hidden aria-label={t("drive.fileUpload")} onChange={(event) => { receive(event.currentTarget.files); event.currentTarget.value = ""; }}/>
    <input ref={folderInput} type="file" multiple hidden aria-label={t("drive.folderUpload")} {...{ webkitdirectory: "" }}
      onChange={(event) => { receive(event.currentTarget.files, true); event.currentTarget.value = ""; }}/>
    {refusedParts && <Suspense fallback={<LoadingBar placement="dialog"/>}><PartsRefused refusal={refusedParts} onClose={() => setRefusedParts(undefined)}/></Suspense>}
    {menu && <Suspense fallback={<LoadingBar placement="dialog"/>}><FloatingMenu menu={menu} container={root} onClose={() => { setMenu(undefined); setSearchMenuChip(undefined); }}/></Suspense>}
    {notice && <div className="dr-toast" role="status" data-testid="drive-toast"><span>{notice.text}</span>
      {notice.actions && notice.actions.length > 0 && <div className="dr-toast-actions">
        {notice.actions.map((toastAction) => (
          <button key={toastAction.label} type="button" data-testid={toastAction.testId} onClick={() => { setNotice(undefined); toastAction.run(); }}>
            {toastAction.label}
          </button>
        ))}
      </div>}
      {notice.undo && <button type="button" onClick={() => { const undo = notice.undo!; setNotice(undefined); void perform(undo); }}>{t("drive.undo")}</button>}
      <button type="button" aria-label={t("drive.close")} onClick={() => setNotice(undefined)}><X size={18}/></button></div>}
    {copyTarget && (() => {
      const targetEditors = editorsFor(copyTarget.file);
      return <Dialog title={t("drive.copyDialog.title")} className="dv-copy-dialog" onClose={() => { if (!copyBusy) setCopyTarget(null); }}>
        <form className="dv-copy-form" data-testid="drive-edit-copy-dialog" onSubmit={(event) => void submitCopy(event)}>
          <p className="dv-copy-body">{t("drive.copyDialog.body", { name: copyTarget.file.name, app: t(productName(copyTarget.kind)) })}</p>
          <label className="dv-copy-field">
            <span>{t("drive.copyDialog.nameLabel")}</span>
            <input
              type="text"
              value={copyTarget.name}
              dir="auto"
              disabled={copyBusy}
              autoFocus
              required
              onChange={(event) => setCopyTarget((current) => current ? { ...current, name: limitedInput(event, NAME_LENGTH) } : current)}
              onKeyDown={(event) => { if (event.key === "Enter" && composing(event)) event.preventDefault(); }}
            />
          </label>
          {targetEditors.length > 1 && <div className="dv-copy-apps" role="radiogroup" aria-label={t("drive.copyDialog.appLabel")}>
            <span className="dv-copy-apps-label">{t("drive.copyDialog.appLabel")}</span>
            <div className="dv-copy-app-pills">
              {targetEditors.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={copyTarget.kind === kind}
                  className={`dv-copy-app-pill ${copyTarget.kind === kind ? "active" : ""}`}
                  disabled={copyBusy}
                  onClick={() => setCopyTarget((current) => current ? { ...current, kind } : current)}
                >
                  <ProductIcon kind={kind} size={18}/>
                  <span>{t(productName(kind))}</span>
                </button>
              ))}
            </div>
          </div>}
          {copyError && <p className="error" role="alert">{copyError}</p>}
          <div className="dialog-actions">
            <button type="button" className="secondary" disabled={copyBusy} onClick={() => setCopyTarget(null)}>
              {t("workspace.cancel")}
            </button>
            <button type="submit" className="primary" data-testid="drive-edit-copy-confirm" disabled={copyBusy || !copyTarget.name.trim()}>
              {t(copyBusy ? "drive.copyDialog.creating" : "drive.copyDialog.confirm")}
            </button>
          </div>
        </form>
      </Dialog>;
    })()}
    {action && <FileDialog action={action} files={files} onSubmit={submit} onClose={() => setAction(undefined)}/>}
    {advanced && <Suspense fallback={<LoadingBar placement="dialog"/>}><AdvancedSearch initial={advanced} onClose={() => setAdvanced(undefined)}
      types={typeFilters().map((entry) => ({ id: entry, label: t(typeName(entry)) }))} owners={owners.map((entry) => ({ id: entry.id, label: entry.name }))}
      labels={labelDefs.map((entry) => ({ id: entry.id, label: entry.name }))} onSearch={(query) => { setAdvanced(undefined); runSearch(query); }}/></Suspense>}
    {customRange && <Suspense fallback={<LoadingBar placement="dialog"/>}><DateRangeDialog initial={customRange} onClose={() => setCustomRange(undefined)}
      onApply={(range) => { const base = customRange; setCustomRange(undefined); runSearch({ ...base, ...range }); }}/></Suspense>}
    {contentQuery !== undefined && scope && <WorkspaceSearch key={scope + page + (here?.id ?? "")} initial={contentQuery.text} files={files} close={() => setContentQuery(undefined)}
      scope={contentQuery.workspace ? undefined : here ? { place: { workspace, type: FILE_RESOURCE, id: here.id }, label: here.name } : { module: "drive", label: t("drive.drive") }}/>}
    {details && <DetailsDialog file={details} files={files} onClose={() => setDetails(undefined)}>
      {sharingHere() && <SentIn key={details.id} id={details.id}/>}
      {sharingHere() && <FileLabelsEditor file={files.find((entry) => entry.id === details.id) ?? details} canEdit={can(details, "canEdit")} definitions={labelDefs} onChanged={() => filesChanged()}/>}
      {sharingHere() && !isContainer(details.kind) && !isTrashed(files, details) && !details.source && can(details, "canDelete") && <Suspense fallback={<LoadingBar/>}>
        <FileSpace key={details.id} id={details.id} onFreed={filesChanged}/>
      </Suspense>}
      {sharingHere() && !isContainer(details.kind) && <Suspense fallback={<LoadingBar/>}>
        <FileApprovalsPanel
          key={details.id}
          file={files.find((entry) => entry.id === details.id) ?? details}
          canEdit={can(details, "canEdit")}
          policy={approvalPolicy}
          refreshToken={detailsKey}
          onRequestApproval={() => setApprovalTarget(files.find((entry) => entry.id === details.id) ?? details)}
          onChanged={() => { filesChanged(); setDetailsKey((k) => k + 1); }}
        />
      </Suspense>}
    </DetailsDialog>}
    {approvalTarget && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <FileApprovalModal
        file={approvalTarget}
        policy={approvalPolicy}
        onClose={() => setApprovalTarget(undefined)}
        onRequested={() => {
          setApprovalTarget(undefined);
          filesChanged();
          setDetailsKey((k) => k + 1);
          setNotice({ text: t("drive.approvals.requestedNotice") });
        }}
      />
    </Suspense>}
    {notifyTarget && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <FileNotificationDialog
        fileId={notifyTarget.id}
        onClose={() => setNotifyTarget(undefined)}
        onSaved={() => setNotice({ text: t("drive.notificationSettingsSaved") })}
      />
    </Suspense>}
    {publishTarget && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <PublishToDriveModal
        file={publishTarget}
        onClose={() => setPublishTarget(undefined)}
        onSubmitted={() => {
          filesChanged();
        }}
      />
    </Suspense>}
    {orgTemplatesOpen && <OrgTemplatesModal parentId={parentId} creationPolicy={creationPolicy} onClose={() => setOrgTemplatesOpen(false)}
      onCreated={(file) => { setOrgTemplatesOpen(false); filesChanged(); open(file); }}/>}
    {importOpen && <Dialog title={t("drive.importFromTools")} className="ow-iw-dialog" onClose={() => setImportOpen(false)}>
      <Suspense fallback={<LoadingBar/>}>
        <ImportWizard mode="member" onCompleted={() => { filesChanged(); }} />
      </Suspense>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={() => setImportOpen(false)}>{t("drive.close")}</button>
      </div>
    </Dialog>}
    {sharing && files.some((file) => file.id === sharing) && <ShareDialog file={files.find((file) => file.id === sharing)!} files={files} onClose={() => setSharing(undefined)}/>}
    {managedDrive && files.some((file) => file.id === managedDrive.id && (mayManageDrive(file) || memberLabel(file) !== undefined)) && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <TeamDriveDialog key={managedDrive.id} id={managedDrive.id} name={managedDrive.name} onClose={() => {
        if (linkedDrive) window.location.replace(filePath(linkedDrive));
        else setManagedDrive(undefined);
      }}/>
    </Suspense>}
    {dialog === "settings" && <SettingsDialog onClose={() => setDialog(undefined)}/>}
    {dialog === "help" && <HelpDialog onClose={() => setDialog(undefined)}/>}
  </PageSurface>;
}
