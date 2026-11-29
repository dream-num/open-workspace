import { WorkspaceError } from "@open-workspace/core/errors";
import { isInstant } from "@open-workspace/intl/time";
import type { VacationReply, VacationUpdate } from "@open-workspace/mail-contracts/vacation";

const vacation = "urn:ietf:params:jmap:vacationresponse";
const sieve = "urn:ietf:params:jmap:sieve";
export type VacationCall = [string, Record<string, unknown>, string];
type Jmap = (calls: VacationCall[], using: string[]) => Promise<VacationCall[]>;

interface NativeVacation { id: string; isEnabled: boolean; fromDate?: string; toDate?: string; subject?: string; textBody?: string; htmlBody?: string }

function checkMessage(input: VacationUpdate) {
  const message = input.message;
  if (!message) return;
  if (!input.enabled) throw new WorkspaceError("invalid_input", "End automatic replies without replacing their message.");
  if (message.start && !isInstant(message.start) || message.end && !isInstant(message.end)) {
    throw new WorkspaceError("invalid_input", "Choose a valid UTC start and end for the vacation reply.");
  }
  if (/[\r\n]/.test(message.subject ?? "") || Buffer.byteLength(message.subject ?? "") >= 512 || Buffer.byteLength(message.text ?? "") >= 2048) {
    throw new WorkspaceError("invalid_input", "The subject must be a single line under 512 bytes and the reply under 2048 bytes.");
  }
  if (message.start && message.end && Date.parse(message.start) >= Date.parse(message.end)) {
    throw new WorkspaceError("invalid_input", "The end of the vacation reply must be later than its start.");
  }
}

export function nativeVacation(mailbox: string, accountId: string, capabilities: Record<string, unknown> | undefined, jmap: Jmap) {
  if (!capabilities?.[vacation] || !capabilities[sieve]) throw new WorkspaceError("unsupported", "This mail server does not offer vacation replies with filter protection for this mailbox.");
  async function get(): Promise<VacationReply> {
    const replies = await jmap([
      ["VacationResponse/get", { accountId, ids: ["singleton"] }, "vacation"],
      ["SieveScript/query", { accountId, filter: { isActive: true }, limit: 2 }, "active"],
      ["SieveScript/get", { accountId, "#ids": { resultOf: "active", name: "SieveScript/query", path: "/ids" }, properties: ["id", "name", "isActive"] }, "scripts"],
    ], [vacation, sieve]);
    const response = replies.find(([method,, id]) => method === "VacationResponse/get" && id === "vacation")?.[1];
    const record = (response?.list as NativeVacation[] | undefined)?.find(entry => entry.id === "singleton");
    const scripts = replies.find(([method,, id]) => method === "SieveScript/get" && id === "scripts")?.[1];
    const ids = replies.find(([method,, id]) => method === "SieveScript/query" && id === "active")?.[1].ids;
    if (!record || typeof record.isEnabled !== "boolean" || typeof response?.state !== "string" || !Array.isArray(ids) || ids.length > 1 ||
      !Array.isArray(scripts?.list) || scripts.list.length !== ids.length ||
      scripts.list.some(entry => !ids.includes(entry.id) || entry.isActive !== true || typeof entry.name !== "string")) {
      throw new WorkspaceError("unavailable", "The mail server did not report the current vacation reply and active filter.");
    }
    const custom = scripts.list.some(entry => entry.name !== "managed");
    return { mailbox, state: response.state, enabled: record.isEnabled, ...(record.fromDate && { start: record.fromDate }), ...(record.toDate && { end: record.toDate }),
      ...(record.subject && { subject: record.subject }), ...(record.textBody && { text: record.textBody }),
      ...(custom ? { restriction: "active_filter" as const } : record.htmlBody ? { restriction: "rich_text" as const } : {}) };
  }
  async function update(input: VacationUpdate, authorize: () => Promise<void>) {
    checkMessage(input);
    const before = await get();
    if (before.state !== input.expectedState) throw new WorkspaceError("conflict", "Vacation settings or mail filters changed. Read the current settings and try again.");
    if (before.restriction === "active_filter" || before.restriction === "rich_text" && input.message) {
      throw new WorkspaceError("precondition_failed", "Preserve the mailbox's existing custom filter or rich reply. Change it in the mail server first.");
    }
    await authorize();
    const patch = { isEnabled: input.enabled, ...(input.message && { fromDate: input.message.start ? new Date(input.message.start).toISOString() : null,
      toDate: input.message.end ? new Date(input.message.end).toISOString() : null, subject: input.message.subject || null, textBody: input.message.text || null, htmlBody: null }) };
    const result = await jmap([["VacationResponse/set", { accountId, ifInState: before.state, update: { singleton: patch } }, "save"]], [vacation]);
    const saved = result.find(([method,, id]) => method === "VacationResponse/set" && id === "save")?.[1];
    if (!saved?.updated || !Object.hasOwn(saved.updated, "singleton")) throw new WorkspaceError("unavailable", "The mail server did not accept this vacation reply.");
    return get();
  }
  return { get, update };
}
