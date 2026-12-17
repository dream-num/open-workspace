import { currentSession, session, sessionScope } from "@open-workspace/client-core/account";
import { sha256Of } from "@open-workspace/client-core/sha256";
import { providerId, type SurfaceDescription } from "@open-workspace/client-core/surface";
import { attachmentReadCapability } from "@open-workspace/core/drive-ai";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { pinnedContext, type ChatAction, type ResolvedContext, type RunAttachment, type RunView, type SessionView } from "@open-workspace/copilot-contracts";

type Checked = NonNullable<RunView["context"]>;
type ChatSummary = Exclude<ChatAction, "draftChatReply">;
const filePrefix = "summary-file-";
export interface Binding {
  name: string;
  surface: SurfaceDescription;
  summary?: ChatSummary | "file";
  file?: RunAttachment;
}

/** A reply belongs to one timeline, even when several threads share the same conversation resource. */
export function matchesPage(binding: Binding, page: SurfaceDescription | ResolvedContext) {
  const pinned = binding.surface;
  if (pinned.providerId !== page.providerId || pinned.surfaceId !== page.surfaceId || page.resources.length !== 1) return false;
  const source = pinned.resources[0];
  const current = page.resources[0];
  const ref = "ref" in current ? current.ref : current;
  if (!source || source.workspace !== ref.workspace || source.type !== ref.type || source.id !== ref.id) return false;
  return pinned.moduleId !== "chat" || pinned.contentRefs?.[0]?.input.thread === page.contentRefs?.[0]?.input.thread;
}

function pageBinding(context: Checked): Binding | undefined {
  const { pinned, providerId, moduleId, surfaceId, resources } = context;
  if (!pinned) return;
  const { name, contentRefs, summary } = pinned;
  return {
    name, summary,
    surface: {
      moduleId, surfaceId, providerId, resources, contentRefs,
      ...(moduleId === "chat" && { viewState: { conversationName: name } }),
    },
  };
}

export function pinPage(context: ResolvedContext) {
  return pageBinding({ ...context, resources: context.resources.map(item => item.ref), pinned: pinnedContext(context) });
}

function fileBinding(file: RunAttachment, workspace: string): Binding {
  const resource = { workspace, type: FILE_RESOURCE, id: file.id };
  const capability = attachmentReadCapability(file);
  return {
    summary: "file", file, name: file.name,
    surface: {
      moduleId: "drive", surfaceId: "drive:selection", providerId: providerId("drive", "file"), resources: [resource],
      contentRefs: capability ? [{ resource, capability, input: { id: file.id }, description: "the summarized file" }] : [],
    },
  };
}

// A pin change between turns belongs to this tab until the next question saves it on the server.
// The last run guards against restoring a stale choice after a turn sent from another device.
function pendingKey(id: string) {
  return "copilot.pin:" + sessionScope(currentSession()) + ":" + id;
}

export function rememberPin(id: string, run?: string, binding?: Binding) {
  try {
    if (run) sessionStorage.setItem(pendingKey(id), JSON.stringify({ run, binding }));
    else sessionStorage.removeItem(pendingKey(id));
  } catch { /* Storage may be disabled. The next turn still saves the pin. */ }
}

export function historyBinding(kept: Pick<SessionView, "id" | "turns">, workspace: string) {
  const first = kept.turns[0];
  if (kept.id.startsWith(filePrefix) && first?.attachments?.length === 1) return fileBinding(first.attachments[0], workspace);
  if (first?.context?.pinned?.summary) return pageBinding(first.context);
  const last = kept.turns.at(-1);
  if (!last) return;
  try {
    const raw = sessionStorage.getItem(pendingKey(kept.id));
    if (raw) {
      const choice = JSON.parse(raw) as { run: string; binding?: Binding };
      if (choice.run === last.id) return choice.binding;
      rememberPin(kept.id);
    }
  } catch { /* Use the server's last saved turn. */ }
  return last.context && pageBinding(last.context);
}

/** Stable in both packs and across devices, including for a file shared into another room.
 * The workspace's session key is shared by all users, so include the signed-in person as well. */
export async function summarySession(source: RunAttachment | SurfaceDescription, action?: ChatSummary) {
  const scope = sessionScope(await session());
  const file = "id" in source;
  const id = file ? source.id : source.resources[0]?.id;
  if (!scope || !id) return;
  const thread = file ? undefined : source.contentRefs?.[0]?.input.thread;
  const key = JSON.stringify([scope, action ?? "file", id, thread]);
  return (file ? filePrefix : "summary-chat-") + await sha256Of(new Blob([key]));
}
