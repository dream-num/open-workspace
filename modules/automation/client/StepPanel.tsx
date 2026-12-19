import { ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { chatFlowSend, chatFlowSource } from "@open-workspace/core/recipient";
import { useId, useMemo, useState, type ReactNode } from "react";
import { FLOW_SCHEDULE_METADATA, type FlowDocument, type FlowFinding, type FlowFunction, type FlowSchedule, type FlowScheduleSettings, type FlowStarter, type FlowTask } from "@open-workspace/automation-contracts";
import type { DstPolicy } from "@open-workspace/core/localization";
import { expressionBody, isExpression, parse, pathOf, piecesOf, valueOf, writePath, type Piece, type Reference } from "@open-workspace/automation-contracts/expression";
import {
  addPath, listFilterOf, readFlow, removePath, replaceTask, schemaOfValue, setPathCondition, slotOf, taskAt, withListFilter, type FlowNode, type ListFilter, type Slot, type Variable,
} from "@open-workspace/automation-contracts/tree";
import { connectorCalls } from "@open-workspace/automation-contracts/connectors";
import { connectionStepIds } from "@open-workspace/automation-contracts/connections";
import {
  DATA_ADHOC_SQL_STEP, DATA_NODE_READ_STEP, DATA_NODE_WRITE_STEP, DATA_SYNC_STEP,
  type DataConnectionView,
} from "@open-workspace/automation-contracts/data-sync";
import { durationParts, waitUntilStep } from "@open-workspace/automation-contracts/durable";
import { TABLE_RECORD_ADDED } from "@open-workspace/automation-contracts/tables";
import { isSheetRangeEvent, sheetWatch, withSheetWatch, type SheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import { isFolderItemEvent } from "@open-workspace/core/files";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { withCalendarOffset, type CalendarOffset } from "@open-workspace/automation-contracts/calendar";
import { AGENT_STARTER_KEY, AGENT_STEP, startsOnAgent, watchedFilters } from "@open-workspace/automation-contracts/judgment";
import { INCOMING_WEBHOOK_STARTER_KEY, startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { chatMessageCreated, chatStarter, isReactionEvent, ownMentionSource, validChatFilter } from "@open-workspace/automation-contracts/chat";
import { useSession } from "@open-workspace/client-core/account";
import { kindById } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, sharedSqlTargets, useAutomationAdminPrivileges, useLoaded } from "./api";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { AddPersonalDataConnectionDialog, FlowAccounts } from "./Connections";
import { NewFlowConnection } from "./AdminConnections";
import { ChatSendAction } from "./ChatSendAction";
import { IncomingWebhookPanel } from "./IncomingWebhookPanel";
import { SkillChoice } from "./SkillChoice";
import { actionDescription, actionHint, displayProperties, eventName, inputChoices, inputLabel, inputOption, inputText, type InputSchema as Schema } from "./labels";
import { CapabilityPicker } from "./CapabilityPicker";
import { MarkIcon, moduleLabel, nodeMark, starterMark } from "./FlowMarks";
import { DriveField } from "./DriveField";
import { driveAttachments, driveLabel, driveTarget } from "./drive-fields";
import { SheetFields } from "./SheetFields";
import { officeJobCapabilities } from "@open-workspace/core/office-jobs";
import { isQueuedOfficeTool, sheetFields, withDriveValue, withFields, type StepInput } from "@open-workspace/automation-contracts/action-inputs";
import { Chip, typesOf, VariablePicker, variablesForSlot } from "./Variables";
import { durationText, isTimed, scheduleLine, stepName, STARTER } from "./Chart";

/*
 * The panel of the selected card (FLW-012): a form made from the step's capability's input schema, where what earlier
 * steps gave is picked as a chip of the right type; the conditions of a Check if; what a loop goes through; the
 * starter. Every change is a change of the definition, saved as a draft and checked again.
 */

type T = (id: string, params?: Record<string, string>) => string;

/** Text with chips in it. A value that is a computation is shown as the expression it is. */
function PiecesInput({ value, onChange, variables, label, schema, id }: { id?: string; value: unknown; onChange(value: unknown): void; variables: Variable[]; label: string; schema?: Schema }) {
  const t = useT();
  const pieces = value === undefined ? [] : piecesOf(value);
  if (!pieces) {
    return <div className="fl-field-expression">
      <input id={id} aria-label={label} value={typeof value === "string" ? value : JSON.stringify(value)} onChange={(event) => onChange(event.target.value)}/>
      <button type="button" className="fl-text-button" onClick={() => onChange("")}>{t("flows.panel.clear")}</button>
    </div>;
  }
  const set = (next: Piece[]) => onChange(next.length ? valueOf(next) : undefined);
  const shown: Piece[] = pieces.length && typeof pieces[pieces.length - 1] === "string" ? pieces : [...pieces, ""];
  return <div className="fl-pieces">
    {shown.map((piece, index) => typeof piece === "string"
      ? <input key={index} id={index === 0 ? id : undefined} aria-label={index === 0 ? label : t("flows.panel.moreText", { name: label })} value={piece} size={Math.max(4, piece.length)}
        onChange={(event) => set(shown.map((each, at) => at === index ? event.target.value : each).filter((each, at, all) => each !== "" || at === all.length - 1 || typeof all[at + 1] !== "string"))}/>
      : <Chip key={index} reference={piece} onRemove={() => set(shown.filter((_each, at) => at !== index))}/>)}
    <VariablePicker optional variables={variables} schema={schema} onPick={(reference) => set([...shown.filter((each) => each !== ""), reference, ""])}/>
  </div>;
}

/** Keep the JSON itself portable. Explain its keys beside the editor, including alternative object shapes. */
function JsonFields({ schema, path }: { schema: Schema; path: string }) {
  const t = useT();
  const entries = new Map<string, Schema>();
  function collect(shape: Schema, prefix: string) {
    for (const [key, field] of Object.entries(displayProperties(shape))) {
      const name = prefix + key;
      if (!entries.has(name)) entries.set(name, field);
      collect(field, name + ".");
    }
    if (shape.items) collect(shape.items as Schema, prefix + "item.");
    for (const variant of (shape.anyOf ?? shape.oneOf ?? []) as Schema[]) {
      if (variant.items) collect(variant.items as Schema, prefix + "item.");
    }
  }
  collect(schema, "");
  if (!entries.size) return null;
  return <details className="fl-field-hint fl-json-fields">
    <summary>{t("flows.panel.fieldGuide")}</summary>
    <dl>{[...entries].map(([key, field]) => {
      const fieldPath = `${path}.${key}`;
      const item = field.items as Schema | undefined;
      const cell = item?.items as Schema | undefined;
      const options = inputChoices(field) ?? inputChoices(item);
      return <div key={key}>
        <dt>{inputText(fieldPath, "label", key.split(".").pop()!)} <code>{key.replaceAll("item.", "")}</code></dt>
        {typeof field.description === "string" && <dd>{inputText(fieldPath, "hint", field.description)}</dd>}
        {typeof item?.description === "string" && <dd>{inputText(fieldPath, "itemHint", item.description)}</dd>}
        {typeof cell?.description === "string" && <dd>{inputText(`${fieldPath}.item`, "itemHint", cell.description)}</dd>}
        {options && <dd>{options.map(option => inputOption(fieldPath, option, t)).join(" · ")}</dd>}
      </div>;
    })}</dl>
  </details>;
}

function fieldChoices(capability: string | undefined, key: string, schema: Schema, value: unknown) {
  const choices = inputChoices(schema);
  if (capability === "sites.project.create" && key === "template" && choices) {
    // Offer the gallery entries, but preserve the current value of a saved flow using a retired ID.
    const starters = kindById("site")?.templates;
    return choices.filter(id => id === "blank" || id === value || starters?.some(entry => entry.id === id));
  }
  return choices;
}

/** One input of a step, by its schema. */
function Field({ name: key, parent, schema, value, onChange, variables, required, problem }: {
  name: string; parent?: string; schema: Schema; value: unknown; onChange(value: unknown): void; variables: Variable[]; required?: boolean; problem?: FlowFinding;
}) {
  const t = useT();
  const id = useId();
  const path = parent && `${parent}.${key}`;
  const name = parent === officeJobCapabilities.result.id && key === "id" ? t("flows.drive.task") : inputLabel(path, key);
  const types = typesOf(schema);
  const choices = fieldChoices(parent, key, schema, value);
  const item = schema.items as Schema | undefined;
  const itemChoices = path ? inputChoices(item) : undefined;
  const cell = item?.items as Schema | undefined;
  const selected = Array.isArray(value) ? value : [];
  const variants = (schema.anyOf ?? schema.oneOf) as Schema[] | undefined;
  const description = schema.description ?? variants?.find(variant => variant.description)?.description;
  const chip = isExpression(value) ? (() => { try { return pathOf(parse(expressionBody(value))); } catch { return undefined; } })() : undefined;
  const picker = <VariablePicker optional variables={variables} schema={schema} onPick={reference => onChange(valueOf([reference]))}/>;
  let control: ReactNode;
  if (choices && !chip) {
    control = <SelectControl id={id} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : choices.find(option => String(option) === event.target.value))}>
      <option value="">{t("flows.panel.choose")}</option>
      {choices.map(option => <option key={String(option)} value={String(option)}>{inputOption(path, option, t)}</option>)}
    </SelectControl>;
  } else if (itemChoices && !chip && (value === undefined || Array.isArray(value)) && selected.every(entry => itemChoices.includes(entry))) {
    control = <><div className="fl-multi-choice" role="group" aria-label={name}>
      {itemChoices.map(option => <label key={String(option)} className="fl-check">
        <input type="checkbox" checked={selected.includes(option)} onChange={event => {
          const next = event.target.checked ? [...selected, option] : selected.filter(entry => entry !== option);
          onChange(next.length ? next : undefined);
        }}/>
        {inputOption(path, option, t)}
      </label>)}
    </div>{picker}</>;
  } else if ((types.includes("number") || types.includes("integer")) && !types.includes("string")) {
    control = chip ? <Chip reference={chip} onRemove={() => onChange(undefined)}/>
      : <div className="fl-inline-value"><input id={id} type="number" value={typeof value === "number" ? value : ""} onChange={(event) => onChange(event.target.value === "" ? undefined : Number(event.target.value))}/>{picker}</div>;
  } else if (types.includes("boolean") && !types.includes("string")) {
    control = chip ? <Chip reference={chip} onRemove={() => onChange(undefined)}/>
      : <div className="fl-inline-value"><SelectControl id={id} value={value === undefined ? "" : String(value)} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value === "true")}>
        <option value="">{t("flows.panel.choose")}</option><option value="true">{t("flows.panel.yes")}</option><option value="false">{t("flows.panel.no")}</option>
      </SelectControl>{picker}</div>;
  } else if (types.includes("object") && !chip) {
    control = <ObjectField name={name} parent={path} schema={schema} value={(value ?? {}) as Record<string, unknown>} onChange={onChange} variables={variables}/>;
  } else if (types.includes("array") && !chip && ((schema.items as Schema | undefined)?.type === "string" || !schema.items)) {
    const items = Array.isArray(value) ? value : [];
    control = <div className="fl-list">
      {items.map((item, index) => <div key={index} className="fl-list-row">
        <PiecesInput label={`${name} ${index + 1}`} value={item} variables={variables} onChange={(next) => onChange(items.map((each, at) => at === index ? next ?? "" : each))}/>
        <button type="button" className="fl-icon-button" aria-label={t("flows.panel.removeItem")} onClick={() => onChange(items.filter((_each, at) => at !== index))}><X size={20}/></button>
      </div>)}
      <div className="fl-list-actions">
        <button type="button" className="fl-text-button" onClick={() => onChange([...items, ""])}><Plus size={16}/>{t("flows.panel.addItem")}</button>
        {picker}
      </div>
    </div>;
  } else if (types.includes("array") && !chip) {
    control = <><textarea id={id} rows={3} value={value === undefined ? "" : JSON.stringify(value)} onChange={(event) => { try { onChange(JSON.parse(event.target.value)); } catch { /* kept until it reads */ } }}/>{picker}</>;
  } else {
    control = <PiecesInput id={id} label={name} value={value} variables={variables} schema={schema} onChange={onChange}/>;
  }
  return <div className={`fl-field ${problem ? "invalid" : ""}`}>
    <label htmlFor={id}>{name}{required ? " *" : ""}</label>
    {typeof description === "string" && <p className="fl-field-hint">{inputText(path, "hint", description)}</p>}
    {typeof item?.description === "string" && <p className="fl-field-hint">{inputText(path, "itemHint", item.description)}</p>}
    {typeof cell?.description === "string" && <p className="fl-field-hint">{inputText(path && `${path}.item`, "itemHint", cell.description)}</p>}
    {path && (item || variants) && <JsonFields path={path} schema={schema}/>}
    {control}
    {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
  </div>;
}

/** A check never calls the selected write operation. Access-only checks are labelled separately. */
function ConnectionTest({ check, accessOnly = false, read = false }: { check(): Promise<boolean>; accessOnly?: boolean; read?: boolean }) {
  const t = useT();
  const [state, setState] = useState<"busy" | "ready" | "failed">();
  async function run() {
    setState("busy");
    try { setState(await check() ? "ready" : "failed"); } catch { setState("failed"); }
  }
  return <>
    <button type="button" className="fl-text-button" disabled={state === "busy"} onClick={() => void run()}>
      {t(state === "busy" ? "flows.connections.testing" : accessOnly ? "flows.hub.checkAccess" : read ? "flows.hub.testRead" : "flows.hub.test")}
    </button>
    {state === "ready" && <span className="fl-field-hint" role="status">{t(accessOnly ? "flows.hub.allowed" : read ? "flows.hub.readOK" : "flows.hub.success")}</span>}
    {state === "failed" && <span className="fl-field-problem" role="alert">{t(accessOnly ? "flows.hub.denied" : read ? "flows.hub.readFailed" : "flows.hub.failed")}</span>}
  </>;
}

/**
 * The connection and the operation of a step that calls an outside service (X6): chosen from the connections the
 * person may use, by name, since a step names a connection and never an address. One it no longer lists, removed or
 * turned off or not theirs to use, stays marked unavailable, with what the checks say of it.
 */
function ConnectionChoice({ input, onChange, problem }: { input: Record<string, unknown>; onChange(next: Record<string, unknown>): void; problem?: FlowFinding }) {
  const t = useT();
  const id = useId();
  const usable = useLoaded(() => api.usableConnections(), []);
  const { canManageConnections } = useAutomationAdminPrivileges();
  const [adding, setAdding] = useState(false);
  const [notGranted, setNotGranted] = useState(false);
  const chosen = typeof input.connection === "string" ? input.connection : "";
  const operation = typeof input.operation === "string" ? input.operation : "";
  const connection = usable.value?.find((entry) => entry.id === chosen);
  return <>
    <div className={`fl-field ${problem ? "invalid" : ""}`}>
      <label htmlFor={`${id}-connection`}>{t("flows.panel.connection")} *</label>
      <p className="fl-field-hint">{t("flows.panel.connectionHint")}</p>
      <SelectControl id={`${id}-connection`} value={chosen} onChange={event => {
        setNotGranted(false);
        onChange(withFields(input, { connection: event.target.value }, ["operation", "query", "body", "headers"]));
      }}>
        <option value="">{t("flows.panel.choose")}</option>
        {chosen && !connection && <option value={chosen}>{t("flows.connectors.unavailable")}</option>}
        {(usable.value ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </SelectControl>
      <div className="fl-drive-actions">
        {canManageConnections && <button type="button" className="fl-text-button" onClick={() => setAdding(true)}>{t("flows.connections.add")}</button>}
        {connection && <ConnectionTest key={chosen} accessOnly={!canManageConnections} check={async () => canManageConnections
          ? (await api.testConnection(chosen)).ok : (await api.usableConnections()).some(entry => entry.id === chosen)}/>}
      </div>
      {adding && <NewFlowConnection onClose={() => setAdding(false)} onCreated={async next => {
        const entries = await usable.reload();
        const available = entries?.some(entry => entry.id === next);
        setNotGranted(!available);
        if (available) onChange(withFields(input, { connection: next }, ["operation", "query", "body", "headers"]));
      }}/>}
      {notGranted && <p role="status" className="fl-field-hint">{t("flows.hub.notGranted")}</p>}
      {usable.value && !usable.value.length && <p className="fl-field-hint">{t("flows.panel.noConnections")}</p>}
      {connection?.needsApproval && <p className="fl-field-hint">{t("flows.panel.connectionApproval")}</p>}
      {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
    </div>
    <div className="fl-field">
      <label htmlFor={`${id}-operation`}>{t("flows.panel.operation")} *</label>
      <SelectControl id={`${id}-operation`} value={operation} disabled={!chosen} onChange={(event) => onChange({ ...input, operation: event.target.value })}>
        <option value="">{t("flows.panel.choose")}</option>
        {operation && !connection?.operations.some((entry) => entry.name === operation) && <option value={operation}>{operation}</option>}
        {(connection?.operations ?? []).map((entry) => <option key={entry.name} value={entry.name}>{entry.description ? `${entry.name}: ${entry.description}` : entry.name}</option>)}
      </SelectControl>
    </div>
  </>;
}

/** Keep an omitted account relative to the runner. Never substitute another account for a saved step. */
function ConnectorChoice({ input, reads, onChange, variables, problem }: {
  input: Record<string, unknown>; reads: boolean; onChange(next: Record<string, unknown>): void; variables: Variable[]; problem?: FlowFinding;
}) {
  const t = useT();
  const id = useId();
  const catalog = useLoaded(api.connectorChoices, []);
  const [managing, setManaging] = useState(false);
  const [manual, setManual] = useState(false);
  const operations = catalog.value?.operations.filter(item => item.reads === reads) ?? [];
  const accounts = new Map(operations.map(item => [item.connection, item]));
  const selected = operations.find(item => item.connector === input.connector &&
    (input.connection === undefined ? item.kind === "personal" : item.connection === input.connection));
  const accessOnly = catalog.value?.connectors.find(entry => entry.id === selected?.connector)?.kind !== "mcp";
  const choices = operations.filter(item => item.connection === selected?.connection);
  const action = choices.find(item => item.operation === input.operation);
  const label = (item: typeof operations[number]) => {
    const connector = catalog.value?.connectors.find(entry => entry.id === item.connector);
    if (item.kind === "organization") {
      const name = connector?.organization.find(account => account.id === item.connection)?.name ?? item.connection;
      return t("flows.connectors.orgChoice", { app: item.connectorName, name });
    }
    if (connector?.signIn === "none") return item.connectorName;
    if (item.connection !== input.connection) return t("flows.connectors.runnerChoice", { app: item.connectorName });
    return item.connectorName + " · " + (connector?.connection?.account ?? t("flows.connectors.personal"));
  };
  const labels = new Map([...accounts.values()].map(item => [item.connection, label(item)]));
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const name of labels.values()) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  const toggle = <button type="button" className="fl-text-button" onClick={() => setManual(!manual)}>
    {t(manual ? "flows.connectors.chooseAccount" : "flows.connectors.manual")}
  </button>;
  // Only the runtime knows the runner. A grant to a flow alone will not appear in the editor's personal catalog.
  if (manual) return <>
    {toggle}
    {Object.entries(connectorCalls.read.input.properties).map(([key, schema]) => <Field key={key} name={key} schema={schema} parent={reads ? connectorCalls.read.id : connectorCalls.write.id}
      value={input[key]} variables={variables} required={connectorCalls.read.input.required.includes(key)}
      onChange={value => {
        const next = { ...input };
        if (value === undefined) delete next[key]; else next[key] = value;
        onChange(next);
      }}/>)}
    {problem && <p className="fl-field-problem">{problem.message} {problem.fix}</p>}
  </>;
  return <>
    <div className="fl-field">
      <label htmlFor={id}>{t("flows.connectors.accountChoice")} *</label>
      <SelectControl id={id} value={selected?.connection ?? ""} onChange={event => {
        const item = accounts.get(event.target.value);
        if (!item) return;
        const next: Record<string, unknown> = { connector: item.connector };
        if (item.kind === "organization") next.connection = item.connection;
        if (item.connector === input.connector && operations.some(op => op.connection === item.connection && op.operation === input.operation)) {
          next.operation = input.operation;
          if (input.arguments !== undefined) next.arguments = input.arguments;
        }
        onChange(next);
      }}>
        <option value="" disabled>{input.connector ? t("flows.connectors.unavailable") : t("flows.panel.choose")}</option>
        {[...labels].map(([key, name]) => <option key={key} value={key}>{repeated.has(name) ? name + " · " + key : name}</option>)}
      </SelectControl>
      <div className="fl-drive-actions">
        <button type="button" className="fl-text-button" onClick={() => setManaging(true)}>{t("flows.hub.manage")}</button>
        {selected && <ConnectionTest key={selected.connection} accessOnly={accessOnly} check={async () => {
          if (accessOnly) {
            const fresh = await callCapability<typeof operations>("automation.connection.operations", {});
            return fresh.some(item => item.reads === reads && item.connector === selected.connector && item.connection === selected.connection);
          }
          await callCapability("automation.connector.check", { connector: selected.connector, connection: selected.connection });
          return true;
        }}/>}
      </div>
      {managing && <FlowAccounts onClose={() => setManaging(false)} onChanged={async () => {
        const updated = await catalog.reload();
        const added = updated?.operations.find(op => op.reads === reads && !accounts.has(op.connection));
        if (added) onChange({ connector: added.connector, ...(added.kind === "organization" ? { connection: added.connection } : {}) });
      }}/>}
      {catalog.error ? <p role="alert">{errorText(catalog.error)}</p> : !catalog.value ? <LoadingBar label={t("flows.loading")}/>
        : !accounts.size && <p className="fl-field-hint">{t("flows.connectors.noMatching")}</p>}
      {problem && <p className="fl-field-problem">{problem.message} {problem.fix}</p>}
    </div>
    <div className="fl-field">
      <label htmlFor={id + "-operation"}>{t("flows.panel.operation")} *</label>
      <SelectControl id={id + "-operation"} disabled={!selected} value={String(input.operation ?? "")} onChange={event => {
        const { arguments: _arguments, ...rest } = input;
        onChange({ ...rest, operation: event.target.value });
      }}>
        <option value="" disabled>{t("flows.panel.choose")}</option>
        {input.operation && !action ? <option disabled value={String(input.operation)}>{String(input.operation)}</option> : null}
        {choices.map(item => <option key={item.operation} value={item.operation}>{item.title ?? item.operation}</option>)}
      </SelectControl>
      {action?.description && <p className="fl-field-hint">{action.description}</p>}
    </div>
    {toggle}
    {(action || input.arguments !== undefined) && <Field name={t("flows.connectors.parameters")} schema={action?.input ?? { type: "object" }}
      value={input.arguments} variables={variables} onChange={value => onChange({ ...input, arguments: value })}/>}
  </>;
}

/** A value written as JSON, such as the schema a callback's body must match: kept as typed until it reads as JSON. */
function JsonField({ name, hint, value, onChange }: { name: string; hint?: string; value: unknown; onChange(value: unknown): void }) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState(value === undefined ? "" : JSON.stringify(value, null, 2));
  const [invalid, setInvalid] = useState(false);
  return <div className={`fl-field ${invalid ? "invalid" : ""}`}>
    <label htmlFor={id}>{name}</label>
    {hint && <p className="fl-field-hint">{hint}</p>}
    <textarea id={id} rows={4} value={text} onChange={(event) => {
      setText(event.target.value);
      if (!event.target.value.trim()) { setInvalid(false); onChange(undefined); return; }
      try { onChange(JSON.parse(event.target.value)); setInvalid(false); } catch { setInvalid(true); }
    }}/>
    {invalid && <p className="fl-field-problem" role="note">{t("flows.panel.notJson")}</p>}
  </div>;
}

/** Object.keys puts integer names first. Keep the edited row under the pointer when blur precedes a click. */
function useFieldOrder(keys: string[]) {
  const [order, setOrder] = useState<string[]>([]);
  const remaining = new Set(keys);
  const names = order.filter(key => remaining.delete(key));
  names.push(...remaining);
  const rememberRename = (name: string, next: string) => setOrder(names.map(key => key === name ? next : key));
  return { names, rememberRename };
}

/** Commit once on blur. A partial name can collide with a sibling. */
function FieldName({ id, label, name, taken, rename }: {
  id?: string; label?: string; name: string; taken(name: string): boolean; rename(name: string): void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<string>();
  const duplicate = draft !== undefined && draft !== name && taken(draft);
  return <>
    <input id={id} aria-label={label} value={draft ?? name} aria-invalid={duplicate}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
      onBlur={() => {
        if (draft !== undefined && draft !== name && !duplicate) rename(draft);
        setDraft(undefined);
      }}/>
    {duplicate && <p role="alert" className="fl-field-problem">{t("flows.panel.duplicateName")}</p>}
  </>;
}

/** An object's fields: named ones by their schemas, others as rows of a name and a value. */
function ObjectField({ name, parent, schema, value, onChange, variables, entry }: { entry?: { name: ReactNode; remove: ReactNode }; name: string; parent?: string; schema: Schema; value: Record<string, unknown>; onChange(value: unknown): void; variables: Variable[] }) {
  const t = useT();
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const extra = schema.additionalProperties === false ? undefined : (typeof schema.additionalProperties === "object" ? schema.additionalProperties as Schema : {});
  const set = (key: string, next: unknown) => {
    const copy = { ...value, [key]: next };
    if (next === undefined) delete copy[key];
    onChange(copy);
  };
  const { names: free, rememberRename } = useFieldOrder(Object.keys(value).filter(key => !Object.hasOwn(properties, key)));
  const taken = (key: string) => Object.hasOwn(value, key) || Object.hasOwn(properties, key);
  const id = useId();
  const members = extra?.properties as Record<string, Schema> | undefined;
  return <fieldset className={entry ? "fl-object fl-record" : "fl-object"}>
    <legend className="sr-only">{name}</legend>
    {entry?.name}
    {Object.entries(properties).map(([key, inner]) => <Field key={key} name={key} parent={parent} schema={entry ? { ...inner, description: undefined } : inner} value={value[key]} variables={variables} onChange={(next) => set(key, next)}
      required={((schema.required ?? []) as string[]).includes(key)}/>)}
    {entry?.remove}
    {members && Object.values(members).some(member => typeof member.description === "string") && <details className="fl-field-hint">
      <summary>{t("flows.panel.fieldHelp")}</summary>
      {Object.entries(members).map(([field, member]) => {
        const path = parent && `${parent}.entry.${field}`;
        return typeof member.description === "string" && <p key={field}>
          <strong>{inputLabel(path, field)}</strong> {inputText(path, "hint", member.description)}
        </p>;
      })}
    </details>}
    {extra && free.map((key, index) => {
      // The key is editable. Keep the input mounted while the user types a new name.
      const fieldId = `${id}-${index}`;
      const input = <FieldName id={fieldId} label={extra.properties ? undefined : t("flows.panel.fieldName", { name })}
        name={key} taken={taken} rename={next => {
          rememberRename(key, next);
          onChange(Object.fromEntries(Object.entries(value).map(([each, item]) => [each === key ? next : each, item])));
        }}/>;
      const remove = <button type="button" className="fl-icon-button" aria-label={t("flows.panel.removeField", { name: key })} onClick={() => set(key, undefined)}><X size={20}/></button>;
      if (extra.properties) return <ObjectField key={index} name={key} parent={parent && `${parent}.entry`} schema={extra}
        value={(value[key] ?? {}) as Record<string, unknown>} variables={variables} onChange={next => set(key, next)}
        entry={{ name: <div className="fl-pair fl-field"><label htmlFor={fieldId}>{t("flows.panel.valueName")}</label>{input}</div>, remove }}/>;
      return <div key={index} className="fl-pair fl-mapping">
        {input}
        <PiecesInput label={t("flows.panel.fieldValue", { name: key })} value={value[key]} variables={variables} onChange={next => set(key, next ?? "")}/>
        {remove}
      </div>;
    })}
    {extra && <button type="button" className="fl-text-button" onClick={() => {
      let index = free.length + 1;
      while (taken(`field${index}`)) index += 1;
      set(`field${index}`, extra.properties ? { type: "string" } : "");
    }}><Plus size={16}/>{t("flows.panel.addField")}</button>}
  </fieldset>;
}

const OPERATORS = ["==", "!=", ">", ">=", "<", "<=", "contains", "empty"] as const;
type Operator = (typeof OPERATORS)[number];
interface Condition { left?: Reference; operator: Operator; right: string }

/** A condition the form can show: a variable, how it compares, and a value. */
export function readCondition(when: string | undefined, item = false): Condition | undefined {
  if (!when) return undefined;
  const body = isExpression(when) ? expressionBody(when) : when;
  const contains = /^\((.+) \| tostring \| contains\((".*")\)\)$/.exec(body);
  const empty = /^\((.+) == null or \1 == ""\)$/.exec(body);
  const compare = /^(.+?) (==|!=|>=|<=|>|<) (.+)$/.exec(body);
  const left = (source: string) => {
    if (item && source.startsWith(".")) source = "$item" + (source === "." ? "" : source.startsWith(".[") ? source.slice(1) : source);
    try { return pathOf(parse(source)); } catch { return undefined; }
  };
  if (contains) { const reference = left(contains[1]); return reference && { left: reference, operator: "contains", right: JSON.parse(contains[2]) as string }; }
  if (empty) { const reference = left(empty[1]); return reference && { left: reference, operator: "empty", right: "" }; }
  if (compare) {
    const reference = left(compare[1]);
    let right: unknown;
    try { right = JSON.parse(compare[3]); } catch { return undefined; }
    return reference && { left: reference, operator: compare[2] as Operator, right: typeof right === "string" ? right : JSON.stringify(right) };
  }
  if (body === "true") return { operator: "==", right: "" };
  return undefined;
}

export function writeCondition({ left, operator, right }: Condition, item = false, textValue = false): string {
  if (!left) return "${ true }";
  let path = writePath(left);
  if (item) {
    const fields = path.slice(left.variable.length + 1);
    path = fields.startsWith(".") ? fields : "." + fields;
  }
  const literal = textValue ? JSON.stringify(right) : right.trim() !== "" && Number.isFinite(Number(right)) ? String(Number(right)) : right === "true" || right === "false" ? right : JSON.stringify(right);
  if (operator === "contains") return `\${ (${path} | tostring | contains(${JSON.stringify(right)})) }`;
  if (operator === "empty") return `\${ (${path} == null or ${path} == "") }`;
  return `\${ ${path} ${operator} ${literal} }`;
}

function ConditionEditor({ when, variables, onChange, label }: { when: string; variables: Variable[]; onChange(when: string): void; label: string }) {
  const t = useT();
  const condition = readCondition(when);
  if (!condition) {
    return <div className="fl-field"><label>{label}</label>
      <input aria-label={label} value={when} onChange={(event) => onChange(event.target.value)}/>
      <button type="button" className="fl-text-button" onClick={() => onChange("${ true }")}>{t("flows.panel.simpleCondition")}</button>
    </div>;
  }
  const set = (change: Partial<Condition>) => onChange(writeCondition({ ...condition, ...change }));
  return <div className="fl-field" role="group" aria-label={label}>
    <span>{t("flows.panel.variable")}</span>
    {condition.left ? <Chip reference={condition.left} onRemove={() => set({ left: undefined })}/>
      : <VariablePicker variables={variables} onPick={(reference) => set({ left: reference })}/>}
    <fieldset className="fl-condition" disabled={!condition.left}>
      <label className="fl-field">{t("flows.panel.operator")}<OperatorChoice value={condition.operator} onChange={operator => set({ operator })}/></label>
      {condition.operator !== "empty" && <label className="fl-field">{t("flows.panel.compareWith")}
        <input value={condition.right} onChange={event => set({ right: event.target.value })}/>
      </label>}
    </fieldset>
  </div>;
}

function OperatorChoice({ value, onChange }: { value: Operator; onChange(value: Operator): void }) {
  const t = useT();
  return <SelectControl aria-label={t("flows.panel.operator")} value={value} onChange={(event) => onChange(event.target.value as Operator)}>
    {OPERATORS.map((operator) => <option key={operator} value={operator}>{t(`flows.operator.${operator === "==" ? "is" : operator === "!=" ? "isNot" : operator === ">" ? "more" : operator === ">=" ? "atLeast" : operator === "<" ? "less" : operator === "<=" ? "atMost" : operator}`)}</option>)}
  </SelectControl>;
}

function FilterFields({ filter, variables, onChange, editable }: { filter: ListFilter; variables: Variable[]; onChange(value: ListFilter): void; editable: boolean }) {
  const t = useT();
  const id = useId();
  const source = piecesOf(filter.list);
  const reference = source?.length === 1 && typeof source[0] !== "string" ? source[0] : undefined;
  const item = schemaOfValue(filter.list, variables)?.items as Schema | undefined;
  const fields = (item?.properties ?? {}) as Record<string, Schema>;
  const condition = readCondition(filter.when, true);
  const field = String(condition?.left?.path[0] ?? "");
  const change = (field: string, operator: Operator, right: string) => onChange({
    ...filter, when: writeCondition({ left: { variable: "item", path: field ? [field] : [] }, operator, right }, true, (field ? fields[field] : item)?.type === "string"),
  });
  return <fieldset disabled={!editable}>
    <div className="fl-field"><label>{t("flows.panel.filterList")}</label>
      {reference ? <Chip reference={reference} onRemove={() => onChange({ ...filter, list: "${ [] }" })}/>
        : <VariablePicker variables={variables.filter((entry) => entry.schema.type === "array" || !entry.schema.type)} onPick={(ref) => onChange({ ...filter, list: `\${ ${writePath(ref)} }` })}/>}
    </div>
    {condition && (!condition.left || (condition.left.variable === "item" && condition.left.path.length <= 1)) ? <>
      <label className="fl-field">{t("flows.panel.filterField")}<input list={id} placeholder={t("flows.panel.wholeItem")} value={field} onChange={(event) => change(event.target.value, condition.operator, condition.right)}/></label>
      <datalist id={id}>{Object.keys(fields).map((key) => <option key={key} value={key}/>)}</datalist>
      <label className="fl-field">{t("flows.panel.operator")}<OperatorChoice value={condition.operator} onChange={(operator) => change(field, operator, condition.right)}/></label>
      {condition.operator !== "empty" && <label className="fl-field">{t("flows.panel.compareWith")}<input value={condition.right} onChange={(event) => change(field, condition.operator, event.target.value)}/></label>}
    </> : <PiecesInput label={t("flows.panel.filterField")} value={filter.when} variables={variables} onChange={(when) => {
      if (isExpression(when)) onChange({ ...filter, when });
    }}/>}
  </fieldset>;
}


type TableValue = { file?: string; sheet?: string; table?: string; name?: string };

function SpreadsheetChoice({ value, onOpen }: { value?: string; onOpen(file: string): void }) {
  const t = useT();
  return <DriveField target="workbook" label={t("flows.table.file")} value={value} required onChange={next => onOpen(typeof next === "string" ? next : "")}/>;
}

function SheetRangeFields({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT();
  const watch = sheetWatch(definition)!;
  const type = definition.schedule!.on!.one!.with.type;
  const ranges = useLoaded(() => watch.file ? api.tables(watch.file) : Promise.resolve(undefined), [watch.file]);
  const change = (watch: SheetWatch) => onChange(withSheetWatch(definition, type, { ...watch, address: watch.name ? undefined : watch.address }));
  return <div className="fl-object">
    <SpreadsheetChoice value={watch.file} onOpen={(file) => change({ file, sheet: "" })}/>
    {Boolean(ranges.error) && <p className="fl-field-problem">{t("flows.table.unreadable")}</p>}
    <label className="fl-field">{t("flows.range.worksheet")}<SelectControl value={watch.sheet} disabled={!ranges.value} onChange={(e) => change({ file: watch.file, sheet: e.target.value })}>
      <option value="">{t("flows.panel.choose")}</option>
      {ranges.value?.sheets.map((sheet) => <option value={sheet.id} key={sheet.id}>{sheet.name}</option>)}
    </SelectControl></label>
    <label className="fl-field">{t("flows.range.watch")}<SelectControl disabled={!watch.sheet} value={watch.name ?? ""} onChange={(e) => change({ ...watch, name: e.target.value })}>
      <option value="">{t("flows.range.fixed")}</option>
      {ranges.value?.names.filter((name) => name.sheet === watch.sheet).map((name) => <option value={name.id} key={name.id}>{name.name} · {name.range}</option>)}
    </SelectControl></label>
    {!watch.name && <label className="fl-field">{t("flows.range.address")}<input disabled={!watch.sheet} value={watch.address ?? ""} onChange={(e) => change({ ...watch, address: e.target.value })}/></label>}
  </div>;
}

/**
 * The spreadsheet and its table or named range (F4), chosen by name from what office.range.list answers as the person
 * choosing: a table is kept by the ids that stay through renames, never by its cells' addresses.
 */
function TableChoice({ value, onChange, problem }: { value: TableValue; onChange(next: TableValue): void; problem?: FlowFinding }) {
  const t = useT();
  const id = useId();
  const ranges = useLoaded(() => value.file ? api.tables(value.file) : Promise.resolve(undefined), [value.file]);
  const sheetName = (sheet: string | null) => ranges.value?.sheets.find((entry) => entry.id === sheet)?.name ?? "";
  const choices = [
    ...(ranges.value?.tables ?? []).map((entry) => ({ key: `table:${entry.id}`, label: `${entry.name} · ${sheetName(entry.sheet)} ${entry.range}`, next: { sheet: entry.sheet, table: entry.id } })),
    ...(ranges.value?.names ?? []).filter((entry) => entry.sheet).map((entry) => ({ key: `name:${entry.id}`, label: `${entry.name} · ${sheetName(entry.sheet)} ${entry.range ?? ""}`, next: { sheet: entry.sheet!, name: entry.id } })),
  ];
  const chosen = value.table ? `table:${value.table}` : value.name ? `name:${value.name}` : "";
  return <>
    <SpreadsheetChoice value={value.file} onOpen={(file) => onChange({ file: file || undefined })}/>
    <div className={`fl-field ${problem ? "invalid" : ""}`}>
      <label htmlFor={`${id}-table`}>{t("flows.table.table")} *</label>
      <SelectControl id={`${id}-table`} value={chosen} disabled={!value.file || !ranges.value} onChange={(event) => {
        const found = choices.find((choice) => choice.key === event.target.value);
        onChange(found ? { file: value.file, ...found.next } : { file: value.file });
      }}>
        <option value="">{t("flows.panel.choose")}</option>
        {chosen && !choices.some((choice) => choice.key === chosen) && <option value={chosen}>{value.table ?? value.name}</option>}
        {choices.map((choice) => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
      </SelectControl>
      {Boolean(ranges.error) && <p className="fl-field-problem" role="note">{t("flows.table.unreadable")}</p>}
      {ranges.value && !choices.length && <p className="fl-field-hint">{t("flows.table.none")}</p>}
      {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
    </div>
  </>;
}

/**
 * Published Data Sync Node picker for Flow authors (BP52 section 4.1):
 * Displays ONLY the node's name, description, sensitivity label badge, version, and user form fields —
 * NEVER connection addresses, credentials, or SQL queries.
 */
function PersonalQuery({ connection, input, write, variables, onChange }: {
  connection: DataConnectionView; input: StepInput; write: boolean; variables: Variable[]; onChange(next: StepInput): void;
}) {
  const t = useT();
  const http = (input.http ?? {}) as StepInput;
  const changeHttp = (changes: StepInput) => onChange({ ...input, http: withFields(http, changes) });
  return <>
    {connection.kind === "http" ? <>
      {write && <label className="fl-field">{t("flows.datasync.httpMethod")}
        <SelectControl value={String(http.method ?? "POST")} onChange={event => changeHttp({ method: event.target.value })}>
          {["POST", "PUT", "PATCH", "DELETE"].map(method => <option key={method}>{method}</option>)}
        </SelectControl>
      </label>}
      <label className="fl-field">{t("flows.datasync.httpPath")}
        <input value={String(http.path ?? "/")} onChange={event => changeHttp({ path: event.target.value })}/>
      </label>
      <label className="fl-field">{t("flows.hub.rowsPath")}
        <input value={String(http.rowsPath ?? "")} onChange={event => changeHttp({ rowsPath: event.target.value || undefined })}/>
      </label>
      <JsonField name={t("flows.hub.queryParams")} value={http.queryParams} onChange={value => changeHttp({ queryParams: value })}/>
      {write && <JsonField name={t("flows.hub.body")} value={http.bodyTemplate} onChange={value => changeHttp({ bodyTemplate: value })}/>}
    </> : <label className="fl-field">{t("flows.hub.sql")} *
      <span className="fl-field-hint">{t("flows.hub.sqlParams")}</span>
      <textarea rows={4} value={String(input.queryTemplate ?? "")} placeholder={t("flows.hub.sqlExample")}
        onChange={event => onChange({ ...input, queryTemplate: event.target.value })}/>
    </label>}
    <Field name={t("flows.hub.parameters")} schema={{ type: "object", additionalProperties: true }}
      value={input.parameters} variables={variables} onChange={parameters => onChange(withFields(input, { parameters }))}/>
  </>;
}

function DataNodeStepForm({
  capabilityId,
  input,
  variables,
  onChange,
  problem,
}: {
  capabilityId: string;
  input: Record<string, unknown>;
  variables: Variable[];
  onChange(next: Record<string, unknown>): void;
  problem?: FlowFinding;
}) {
  const t = useT();
  const id = useId();
  const isAdhoc = capabilityId === DATA_ADHOC_SQL_STEP;
  const isSync = capabilityId === DATA_SYNC_STEP;
  const isWrite = capabilityId === DATA_NODE_WRITE_STEP;
  const nodes = useLoaded(() => api.dataNodes().then(r => r.nodes), []);
  const personal = useLoaded(() => api.dataConnections("personal").then(r => r.connections), []);
  const policy = useLoaded(() => api.personalDataPolicy(), []);
  const [adding, setAdding] = useState(false);
  const mayAdd = policy.value?.allowed && (!isWrite || policy.value.outboundWritePolicy === "ask_first");
  const sources = (personal.value ?? []).filter(conn => policy.value?.allowed && conn.enabled && (!isAdhoc || conn.kind !== "http") && (!isWrite || (policy.value?.outboundWritePolicy === "ask_first"
    && (conn.kind === "http" || conn.accessMode === "read_write"))));
  const source = sources.find(conn => conn.id === input.connectionId);
  if (isAdhoc) {
    const shared = sharedSqlTargets(nodes.value ?? []);
    const selected = source ?? shared.find(entry => entry.id === input.connectionId);
    const select = (connectionId: string) => onChange(withFields(input, { connectionId: connectionId || undefined }));
    return <div className="fl-field">
      <label htmlFor={id}>{t("flows.hub.database")} *</label>
      <SelectControl id={id} value={selected?.id ?? ""} onChange={event => select(event.target.value)}>
        <option value="">{t(input.connectionId ? "flows.connectors.unavailable" : "flows.panel.choose")}</option>
        {sources.length > 0 && <optgroup label={t("flows.hub.personal")}>
          {sources.map(conn => <option key={conn.id} value={conn.id}>{conn.name} · {t(`flows.datasync.kind.${conn.kind}`)}</option>)}
        </optgroup>}
        {shared.length > 0 && <optgroup label={t("flows.hub.nodes")}>
          {shared.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </optgroup>}
      </SelectControl>
      <div className="fl-drive-actions">
        {mayAdd && <button type="button" className="fl-text-button" onClick={() => setAdding(true)}>{t("flows.datasync.personal.add")}</button>}
        {selected && <ConnectionTest key={selected.id} check={async () => (await api.testDataConnection(selected.id)).ok}/>}
      </div>
      {adding && <AddPersonalDataConnectionDialog sqlOnly onClose={() => setAdding(false)} onDone={conn => {
        personal.setValue(previous => [...(previous ?? []), conn]);
        select(conn.id);
        setAdding(false);
      }}/>}
      {Boolean(nodes.error || personal.error || policy.error) && <p role="alert" className="fl-field-problem">{t("flows.hub.loadFailed")}</p>}
      {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
    </div>;
  }
  const clearSource = ["connectionId", "nodeId", "nodeVersion", "queryTemplate", "parameters", "http", "approvalRequestId"];
  const pickSource = (conn: DataConnectionView) => {
    const target = conn.kind === "http" ? { http: { method: isWrite ? "POST" : "GET", path: "/" } } : {};
    onChange(withFields(input, { connectionId: conn.id, ...target }, clearSource));
  };
  const eligible = (nodes.value ?? []).filter((n) => (isWrite ? n.accessMode === "write" : n.accessMode === "read"));
  const selectedId = typeof input.nodeId === "string" ? input.nodeId : "";
  const chosen = eligible.find((n) => n.id === selectedId);
  const params = (input.parameters && typeof input.parameters === "object" && !Array.isArray(input.parameters))
    ? (input.parameters as Record<string, unknown>)
    : {};

  const pickNode = (nodeId: string) => {
    const found = eligible.find((n) => n.id === nodeId);
    onChange(withFields(input, found ? { nodeId, nodeVersion: found.currentVersion } : {}, clearSource));
  };

  const setParam = (key: string, value: unknown) => {
    const nextParams = { ...params };
    if (value === undefined || value === "") delete nextParams[key];
    else nextParams[key] = value;
    onChange({ ...input, parameters: nextParams });
  };

  return <div className="fl-ds-step-form">
    <div className={`fl-field ${problem ? "invalid" : ""}`}>
      {(!isWrite || mayAdd || sources.length > 0 || input.connectionId !== undefined) && <>
        <label htmlFor={id + "-personal"}>{t("flows.hub.personal")}</label>
        <SelectControl id={id + "-personal"} value={source?.id ?? ""} onChange={event => {
          const picked = sources.find(conn => conn.id === event.target.value);
          if (picked) pickSource(picked);
          else pickNode("");
        }}>
          <option value="">{t(input.connectionId ? "flows.connectors.unavailable" : "flows.hub.useNode")}</option>
          {sources.map(conn => <option key={conn.id} value={conn.id}>{conn.name} · {t(`flows.datasync.kind.${conn.kind}`)}</option>)}
        </SelectControl>
        <div className="fl-drive-actions">
          {mayAdd && <button type="button" className="fl-text-button" onClick={() => setAdding(true)}>{t("flows.datasync.personal.add")}</button>}
          {source && <ConnectionTest key={source.id} check={async () => (await api.testDataConnection(source.id)).ok}/>}
        </div>
        {adding && <AddPersonalDataConnectionDialog write={isWrite} onClose={() => setAdding(false)} onDone={conn => {
          personal.setValue(previous => [...(previous ?? []), conn]);
          pickSource(conn);
          setAdding(false);
        }}/>}
      </>}
      {Boolean(nodes.error || personal.error) && <p role="alert" className="fl-field-problem">{t("flows.hub.loadFailed")}</p>}
      {source ? <PersonalQuery key={source.id} connection={source} input={input} write={isWrite} onChange={onChange} variables={variables}/> : <>
      <label htmlFor={`${id}-node`}>{t("flows.datasync.step.node")} *</label>
      <SelectControl id={`${id}-node`} value={selectedId} onChange={(e) => pickNode(e.target.value)}>
        <option value="">{t("flows.panel.choose")}</option>
        {selectedId && !chosen && <option value={selectedId}>{t("flows.connectors.unavailable")}</option>}
        {eligible.map((node) => <option key={node.id} value={node.id}>
          {node.name} (v{node.currentVersion})
        </option>)}
      </SelectControl>
      {eligible.length === 0 && nodes.value && <p className="fl-field-hint">{t("flows.datasync.step.noNodes")}</p>}
      {chosen && <div className="fl-drive-actions">
        {isWrite || Object.values(params).some(isExpression) ?
          <ConnectionTest key={chosen.id} accessOnly check={async () => (await api.dataNodes()).nodes.some(node => node.id === chosen.id)}/>
          : <ConnectionTest key={JSON.stringify([chosen.id, input.nodeVersion, params])} read check={async () => {
            await callCapability(DATA_NODE_READ_STEP, { nodeId: chosen.id, nodeVersion: input.nodeVersion, parameters: params });
            return true;
          }}/>}

      </div>}
      </>}
      {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
    </div>

    {chosen && <div className="fl-ds-node-card">
      <div className="fl-ds-node-card-head">
        <strong>{chosen.name}</strong>
        <span className="fl-badge">v{typeof input.nodeVersion === "number" ? input.nodeVersion : chosen.currentVersion}</span>
        {chosen.sensitivityLabelName && <span className="fl-badge">{t("flows.datasync.labelBadge", { name: chosen.sensitivityLabelName })}</span>}
      </div>
      {chosen.description && <p className="fl-field-hint">{chosen.description}</p>}
      {chosen.callerBoundFields.length > 0 && <p className="fl-field-hint">
        {t("flows.datasync.step.callerBound", { fields: chosen.callerBoundFields.join(", ") })}
      </p>}
    </div>}

    {chosen && chosen.parameterSchema.map((field) => {
      const schema: Schema = field.type === "number" || field.type === "integer"
        ? { type: field.type, ...(field.description ? { description: field.description } : {}) }
        : field.type === "boolean"
          ? { type: "boolean", ...(field.description ? { description: field.description } : {}) }
          : field.options?.length
            ? { type: "string", enum: field.options, ...(field.description ? { description: field.description } : {}) }
            : { type: "string", ...(field.description ? { description: field.description } : {}) };
      return <Field key={field.name} name={field.label || field.name} schema={schema} value={params[field.name]}
        required={field.required} variables={variables} onChange={(value) => setParam(field.name, value)}/>;
    })}

    {isSync && <DriveField target="data" label={t("flows.datasync.step.targetFile")} required variables={variables}
      value={input.targetFileId} onChange={value => onChange(withDriveValue(capabilityId, input, "targetFileId", value))}/>}
  </div>;
}

/** Whether other agents may start a manual flow over A2A, and what they are told it does (F4). */
function AgentOffer({ definition, onChange }: { definition: FlowDocument; onChange(definition: FlowDocument): void }) {
  const t = useT();
  const id = useId();
  const metadata = definition.document.metadata ?? {};
  const offer = (metadata.agent ?? {}) as { offered?: boolean; description?: string };
  const write = (next: { offered: boolean; description?: string }) => {
    const { agent: _agent, ...rest } = metadata;
    const agent = next.offered || next.description ? { offered: next.offered, ...(next.description ? { description: next.description } : {}) } : undefined;
    onChange({ ...definition, document: { ...definition.document, metadata: { ...rest, ...(agent ? { agent } : {}) } } });
  };
  return <div className="fl-object">
    <label className="fl-check"><input type="checkbox" checked={offer.offered === true} onChange={(event) => write({ offered: event.target.checked, ...(offer.description ? { description: offer.description } : {}) })}/>{t("flows.agent.offer")}</label>
    <p className="fl-field-hint">{t("flows.agent.offerHint")}</p>
    {offer.offered && <div className="fl-field">
      <label htmlFor={`${id}-agent`}>{t("flows.agent.description")}</label>
      <textarea id={`${id}-agent`} rows={3} maxLength={1000} value={offer.description ?? ""} onChange={(event) => write({ offered: true, description: event.target.value })}/>
    </div>}
  </div>;
}

export interface PanelProps {
  file: string;
  definition: FlowDocument;
  node?: FlowNode;
  selected: string;
  functions: Map<string, FlowFunction>;
  starters: FlowStarter[];
  findings: FlowFinding[];
  editable: boolean;
  activeSchedule?: FlowSchedule;
  onChange(definition: FlowDocument): void;
  onRemove(pointer: string): void;
  onMove(pointer: string, offset: -1 | 1): void;
  onPlace(pointer: string, destination: Slot): void;
}

/** Every insertion point reachable by dragging, also reachable from a keyboard. */
function MoveTo({ definition, pointer, onPlace }: { definition: FlowDocument; pointer: string; onPlace(slot: Slot): void }) {
  const t = useT();
  const current = slotOf(pointer);
  const groups: { label: string; choices: { slot: Slot; name: string }[] }[] = [];
  function visit(nodes: FlowNode[], sequence: string, label: string) {
    const choices = Array.from({ length: nodes.length + 1 }, (_, index) => ({
      slot: { sequence, index }, name: nodes[index] ? t("flows.panel.before", { name: nodes[index].name }) : t("flows.panel.atEnd"),
    })).filter(({ slot }) => sequence !== current.sequence || (slot.index !== current.index && slot.index !== current.index + 1));
    if (choices.length) groups.push({ label, choices });
    for (const node of nodes) {
      if (node.pointer === pointer) continue;
      if (node.kind === "branch") {
        for (const path of node.paths) visit(path.steps, path.sequence, `${label} / ${node.name} / ${path.label}`);
      } else if (node.kind === "loop" || node.kind === "group") visit(node.body, node.sequence, `${label} / ${node.name}`);
      else if (node.kind === "try") {
        visit(node.body, node.sequence, `${label} / ${node.name} / ${t("flows.chart.tryBody")}`);
        visit(node.recovery, node.handler, `${label} / ${node.name} / ${t("flows.chart.catchBody")}`);
      }
    }
  }
  visit(readFlow(definition), "/do", t("flows.chart.steps"));
  return <SelectControl aria-label={t("flows.panel.moveTo")} value="" disabled={!groups.length} onChange={(event) => {
    const choice = groups.flatMap((group) => group.choices).find(({ slot }) => `${slot.sequence}#${slot.index}` === event.target.value);
    if (choice) onPlace(choice.slot);
  }}>
    <option value="" disabled>{t("flows.panel.moveTo")}</option>
    {groups.map(({ label, choices }) => <optgroup key={choices[0].slot.sequence} label={label}>
      {choices.map(({ slot, name }) => <option key={slot.index} value={`${slot.sequence}#${slot.index}`}>{name}</option>)}
    </optgroup>)}
  </SelectControl>;
}

function TemplateField({ value, variables, change }: { value: unknown; variables: Variable[]; change(value?: string): void }) {
  const t = useT();
  const id = useId();
  const templates = useLoaded(api.templates, []);
  const options = templates.value?.filter(entry => entry.status === "published") ?? [];
  return <div className="fl-field">
    <label htmlFor={id}>{t("flows.drive.template")} *</label>
    <SelectControl id={id} value={typeof value === "string" ? value : ""} onChange={event => change(event.target.value || undefined)}>
      <option value="">{t("flows.panel.choose")}</option>
      {typeof value === "string" && !options.some(entry => entry.id === value) && <option value={value}>{t("flows.drive.templateMissing")}</option>}
      {options.map(template => <option key={template.id} value={template.id}>{template.title}</option>)}
    </SelectControl>
    {(Boolean(templates.error) || templates.value && !options.length) && <p className="fl-field-hint">{t("flows.drive.templateMissing")}</p>}
    <VariablePicker variables={variables} schema={{ type: "string" }} onPick={ref => change(valueOf([ref]))}/>
  </div>;
}

/** Queued Office tools take the same input as their direct action. Keep arbitrary existing expressions editable. */
function QueuedOfficeFields({ functions, ...props }: ActionFieldsProps & { functions: Map<string, FlowFunction> }) {
  const t = useT();
  const id = useId();
  const { input, change } = props;
  const tools = [...functions.values()].filter(fn => isQueuedOfficeTool(fn.id));
  const selected = tools.find(fn => fn.id === input.capability);
  if (input.capability && !selected || input.input && (typeof input.input !== "object" || Array.isArray(input.input))) return <ActionFields {...props}/>;
  return <>
    <div className="fl-field">
      <label htmlFor={id}>{t("flows.drive.tool")} *</label>
      <SelectControl id={id} value={selected?.id ?? ""} onChange={event => change({ capability: event.target.value, input: {} })}>
        <option value="">{t("flows.panel.choose")}</option>
        {tools.map(tool => <option key={tool.id} value={tool.id}>{stepName(tool.name, t)}</option>)}
      </SelectControl>
      {!selected && <VariablePicker variables={props.variables} schema={{ type: "string" }} onPick={ref => change({ ...input, capability: valueOf([ref]) })}/>}
    </div>
    {selected && <ActionFields key={selected.id} action={selected.id} properties={selected.input.properties as Record<string, Schema>}
      required={(selected.input.required ?? []) as string[]} input={(input.input ?? {}) as StepInput} variables={props.variables}
      change={next => change({ ...input, input: next })} problem={key => props.problem("input/" + key)}/>}
  </>;
}

interface ActionFieldsProps {
  action: string;
  properties: Record<string, Schema>;
  required: string[];
  input: StepInput;
  variables: Variable[];
  problem(key: string): FlowFinding | undefined;
  change(next: StepInput): void;
}

function ActionFields({ action, properties, required, input, variables, problem, change }: ActionFieldsProps) {
  const t = useT();
  const sheet = sheetFields(action);
  const linked = Object.keys(properties).filter(key => sheet?.keys.includes(key));
  function field(key: string) {
    const schema = properties[key];
    const path = action + "." + key;
    const target = driveTarget(action, key);
    const issue = problem(key);
    const attachments = key === "attachments" && driveAttachments(action, input[key]);
    if (attachments) {
      const label = t("flows.drive.attachments");
      return <div key={key} className="fl-field">
        <DriveField target="file" label={label} value={attachments.ids} multiple
          variables={variables.filter(variable => !typesOf(variable.schema).includes("array"))}
          limit={typeof schema.maxItems === "number" ? schema.maxItems : undefined}
          onChange={ids => change(withFields(input, { [key]: attachments.update(Array.isArray(ids) ? ids : []) }))}/>
        <details className="fl-field-hint">
          <summary>{t("flows.panel.technicalDetails")}</summary>
          <JsonField key={JSON.stringify(input[key])} name={label} value={input[key]} onChange={value => change(withFields(input, { [key]: value }))}/>
        </details>
      </div>;
    }
    if ((action === "office.template.org.use" || action === "office.template.org.cover") && key === "id" && !isExpression(input.id)) {
      return <TemplateField key={key} value={input.id} variables={variables} change={id => change(withFields(input, { id }))}/>;
    }
    if (target) {
      const label = driveLabel(target, key, t);
      const hint = typeof schema.description === "string" && (key === "sources" || key === "sample" || key === "attachments")
        ? inputText(path, "hint", schema.description) : undefined;
      return <DriveField key={key} target={target} label={label} hint={hint} required={required.includes(key)}
        value={input[key]} multiple={schema.type === "array"} limit={typeof schema.maxItems === "number" ? schema.maxItems : undefined}
        variables={variables} problem={issue && [issue.message, issue.fix].join(" ")}
        onChange={value => change(withDriveValue(action, input, key, value))}/>;
    }
    return <Field key={key} name={key} parent={action} schema={schema} value={input[key]} variables={variables} required={required.includes(key)}
      problem={issue} onChange={value => change(withFields(input, { [key]: value }))}/>;
  }
  return <>{Object.keys(properties).map(key => {
    if (!sheet || !linked.includes(key)) return field(key);
    if (key !== linked[0]) return null;
    return <SheetFields key={JSON.stringify([action, input[sheet.file]])} action={action} input={input} keys={linked}
      variables={variables} render={field} change={change}/>;
  })}</>;
}

export function StepPanel(props: PanelProps) {
  const t = useT();
  const { definition, node, functions, starters, editable, onChange } = props;
  const eventType = (definition.schedule as { on?: { one?: { with?: { type?: string } } } } | undefined)?.on?.one?.with?.type;
  if (props.selected === STARTER) return <StarterPanel {...props}/>;
  if (!node) return <p className="fl-panel-empty">{t("flows.panel.choose")}</p>;
  const variables = variablesForSlot(definition, slotOf(node.pointer), functions, starters, t);
  const replace = (task: FlowTask) => onChange(replaceTask(definition, node.pointer, task));
  // A warning about the whole action already appears in its effect note and in Checks.
  const problemAt = (path: string) => props.findings.find(finding =>
    finding.severity === "error" && (finding.pointer === path || finding.pointer?.startsWith(`${path}/`)));
  const actions = editable && <div className="fl-panel-actions">
    <MoveTo definition={definition} pointer={node.pointer} onPlace={(slot) => props.onPlace(node.pointer, slot)}/>
    <button type="button" className="fl-icon-button" aria-label={t("flows.panel.moveUp")} title={t("flows.panel.moveUp")} onClick={() => props.onMove(node.pointer, -1)}><ArrowUp size={20}/></button>
    <button type="button" className="fl-icon-button" aria-label={t("flows.panel.moveDown")} title={t("flows.panel.moveDown")} onClick={() => props.onMove(node.pointer, 1)}><ArrowDown size={20}/></button>
    <button type="button" className="fl-icon-button" aria-label={t("flows.panel.remove")} title={t("flows.panel.remove")} onClick={() => props.onRemove(node.pointer)}><Trash2 size={20}/></button>
  </div>;

  const mark = nodeMark(node, t);
  const heading = (title: string) => <div className="fl-panel-head">
    <h2><span className="fl-card-icon" aria-hidden><MarkIcon mark={mark} size={24}/></span>{title}</h2>
    {actions}
  </div>;

  if (node.kind === "call") {
    const fn = functions.get(node.function);
    const input = ((node.task as { with?: Record<string, unknown> }).with ?? {});
    const properties = ((fn?.input.properties ?? {}) as Record<string, Schema>);
    const required = (fn?.input.required ?? []) as string[];
    const capId = node.function.split(":")[0];
    const until = capId === waitUntilStep.id;
    const outside = connectionStepIds.includes(capId);
    const connector = capId === connectorCalls.read.id || capId === connectorCalls.write.id;
    const adhoc = capId === DATA_ADHOC_SQL_STEP;
    const dataNodeStep = capId === DATA_NODE_READ_STEP || capId === DATA_NODE_WRITE_STEP || capId === DATA_SYNC_STEP;
    // The agent's step (WA4): the shape of its answer is a JSON Schema, written as one.
    const chatSend = capId === chatFlowSend;
    const asks = capId === AGENT_STEP;
    // The Ask step's skills are chosen by name among the owner's, not typed (FLW-016).
    const skilled = capId === "automation.ai.ask";
    const description = fn && actionDescription(fn);
    const technical = fn && <details className="fl-field-hint">
      <summary>{t("flows.panel.technicalDetails")}</summary>
      <code>{fn.id}</code>
    </details>;
    const hint = fn ? actionHint(fn, t, description) : t("flows.panel.missingFunction", { name: stepName(node.function, t) });
    const change = (next: Record<string, unknown>) => replace({ ...node.task, with: next } as FlowTask);
    return <div className="fl-panel-form">
      {heading(stepName(node.function, t))}
      <p className="fl-panel-lead">{hint}</p>
      {description && description !== hint ? <details className="fl-field-hint">
        <summary>{t("flows.panel.actionDetails")}</summary>
        <p>{description}</p>
        {technical}
      </details> : technical}
      {fn && fn.effect !== "none" && <p className="fl-panel-note">{t(`flows.effect.${fn.effect}`)}{fn.preview ? ` ${t("flows.effect.previews")}` : ""}</p>}
      <fieldset disabled={!editable}>
        <legend className="sr-only">{t("flows.panel.inputs")}</legend>
        {chatSend && <ChatSendAction key={JSON.stringify([props.file, node.pointer, input])} file={props.file}
          from={chatFlowSource(eventType) ? (definition.schedule as { on?: { one?: { with?: { data?: { conversation?: string } } } } }).on?.one?.with?.data?.conversation : undefined}
          input={input} onChange={change} textControl={(value, onChange) => <PiecesInput value={value} onChange={onChange} variables={variables}
            schema={{ type: "string" }} label={t("flows.chatMessage.text")}/>}
          memberControl={onPick => <VariablePicker variables={variables} schema={{ type: "string" }} onPick={onPick}/>}/>}
        {connector && <ConnectorChoice key={node.pointer} input={input} reads={capId === connectorCalls.read.id} variables={variables} onChange={change}
          problem={problemAt(`${node.pointer}/with/connector`) ?? problemAt(`${node.pointer}/with/operation`)}/>}
        {outside && <ConnectionChoice key={"service:" + node.pointer} input={input} onChange={change} problem={problemAt(`${node.pointer}/with/connection`) ?? problemAt(`${node.pointer}/with/operation`)}/>}
        {(dataNodeStep || adhoc) && <DataNodeStepForm key={"data:" + node.pointer} capabilityId={capId} input={input} variables={variables} onChange={change} problem={problemAt(`${node.pointer}/with/${adhoc ? "connectionId" : "nodeId"}`) ?? problemAt(node.pointer)}/>}
        {until && <div className="fl-field">
          <label htmlFor="fl-until">{t("flows.panel.waitUntil")}</label>
          {isExpression(input.at) ? <PiecesInput label={t("flows.panel.waitUntil")} value={input.at} variables={variables} onChange={(at) => change({ at })}/>
            : <><input id="fl-until" type="datetime-local" step="0.001" value={typeof input.at === "string" ? input.at.replace(/Z$/, "") : ""} onChange={(event) => {
              const value = event.currentTarget.value;
              change(value ? { at: `${value.length === 16 ? `${value}:00` : value}Z` } : {});
            }}/><VariablePicker variables={variables} schema={properties.at} onPick={(reference) => change({ at: `\${ ${writePath(reference)} }` })}/></>}
          {problemAt(`${node.pointer}/with/at`) && <p className="fl-field-problem">{problemAt(`${node.pointer}/with/at`)?.message}</p>}
        </div>}
        {capId === officeJobCapabilities.submit.id && <QueuedOfficeFields key={node.pointer} action={capId} properties={properties} functions={functions}
          required={required} input={input} variables={variables} problem={key => problemAt(`${node.pointer}/with/${key}`)} change={change}/>}
        {!chatSend && !until && !dataNodeStep && !connector && capId !== officeJobCapabilities.submit.id && <ActionFields key={node.pointer} action={capId}
          properties={Object.fromEntries(Object.entries(properties)
            .filter(([key]) => !adhoc || key !== "connectionId")
            .filter(([key]) => !outside || !["connection", "operation", "schema"].includes(key))
            .filter(([key]) => !asks || key !== "output").filter(([key]) => !skilled || key !== "skills"))}
          required={required} input={input} variables={variables} problem={key => problemAt(`${node.pointer}/with/${key}`)} change={change}/>}
        {asks && <JsonField name={t("flows.agentStep.output")} hint={t("flows.agentStep.outputHint")} value={input.output}
          onChange={(value) => { const next = { ...input }; if (value === undefined) delete next.output; else next.output = value; change(next); }}/>}
        {skilled && <SkillChoice value={input.skills} problem={problemAt(`${node.pointer}/with/skills`)}
          onChange={(value) => { const next = { ...input }; if (value === undefined) delete next.skills; else next.skills = value; change(next); }}/>}
        {outside && properties.schema && <JsonField name={inputLabel(`${capId}.schema`, "schema")}
          hint={typeof properties.schema.description === "string" ? inputText(`${capId}.schema`, "hint", properties.schema.description) : undefined} value={input.schema}
          onChange={(value) => { const next = { ...input }; if (value === undefined) delete next.schema; else next.schema = value; change(next); }}/>}
      </fieldset>
    </div>;
  }
  if (node.kind === "branch") {
    return <div className="fl-panel-form">
      {heading(t("flows.step.checkIf"))}
      <p className="fl-panel-lead">{t("flows.panel.checkIfLead")}</p>
      <fieldset disabled={!editable}>
        <legend className="sr-only">{t("flows.panel.paths")}</legend>
        {node.paths.map((path, index) => <div key={path.name} className="fl-path-form">
          <div className="fl-field">
            <label htmlFor={`${node.pointer}-${path.name}`}>{t("flows.panel.pathName")}</label>
            <input id={`${node.pointer}-${path.name}`} value={path.label} onChange={(event) => {
              const found = taskAt(definition, path.pointer);
              if (found) onChange(replaceTask(definition, path.pointer, { ...found.task, metadata: { ...found.task.metadata, label: event.target.value } }));
            }}/>
          </div>
          {path.when !== undefined
            ? <ConditionEditor label={t("flows.panel.pathCondition", { name: path.label })} when={path.when} variables={variables}
              onChange={(when) => onChange(setPathCondition(definition, node.pointer, path.name, when))}/>
            : <p className="fl-field-hint">{t("flows.panel.otherwise")}</p>}
          {node.paths.length > 2 && <button type="button" className="fl-text-button" onClick={() => onChange(removePath(definition, node.pointer, path.name))}>
            <Trash2 size={16}/>{t("flows.panel.removePath")}</button>}
          {index === node.paths.length - 2 && <button type="button" className="fl-text-button" onClick={() => onChange(addPath(definition, node.pointer, t("flows.panel.newPath")))}>
            <Plus size={16}/>{t("flows.panel.addPath")}</button>}
        </div>)}
      </fieldset>
    </div>;
  }
  if (node.kind === "loop") {
    const listVariables = variables.filter((variable) => typesOf(variable.schema).includes("array"));
    const over = (() => { try { return isExpression(node.task.for.in) ? pathOf(parse(expressionBody(node.task.for.in))) : undefined; } catch { return undefined; } })();
    return <div className="fl-panel-form">
      {heading(t("flows.step.forEach"))}
      <p className="fl-panel-lead">{t("flows.panel.loopLead")}</p>
      <div className="fl-field"><label>{t("flows.panel.loopOver")}</label>
        {over ? <Chip reference={over} onRemove={editable ? () => replace({ ...node.task, for: { ...node.task.for, in: "${ [] }" } } as FlowTask) : undefined}/>
          : <VariablePicker variables={listVariables} onPick={(reference) => replace({ ...node.task, for: { ...node.task.for, in: `\${ ${writePath(reference)} }` } } as FlowTask)}/>}
        {problemAt(`${node.pointer}/for/in`) && <p className="fl-field-problem" role="note">{problemAt(`${node.pointer}/for/in`)!.message}</p>}
      </div>
    </div>;
  }
  if (node.kind === "set") {
    const filter = listFilterOf(node.task);
    if (filter) return <div className="fl-panel-form">
      {heading(t("flows.step.filter"))}
      <FilterFields filter={filter} editable={editable} variables={variables} onChange={(value) => replace(withListFilter(node.task, value))}/>
    </div>;
    return <div className="fl-panel-form">
      {heading(t("flows.step.set"))}
      <ObjectField name={node.name} schema={{ type: "object", additionalProperties: {} }} value={(node.task as { set: Record<string, unknown> }).set} variables={variables}
        onChange={(value) => replace({ ...node.task, set: value } as FlowTask)}/>
    </div>;
  }
  if (node.kind === "wait") {
    const problem = problemAt(`${node.pointer}/wait`);
    return <div className="fl-panel-form">
      {heading(t("flows.step.wait"))}
      <p className="fl-panel-lead">{t("flows.panel.waitLead")}</p>
      <DurationField label={t("flows.panel.waitFor")} value={node.task.wait} disabled={!editable} onChange={(wait) => replace({ ...node.task, wait } as FlowTask)}/>
      {problem && <p className="fl-field-problem" role="note">{problem.message}</p>}
    </div>;
  }
  if (node.kind === "listen") {
    const filter = (node.task as { listen?: { to?: { one?: { with?: Record<string, unknown> } } } }).listen?.to?.one?.with ?? {};
    const problem = problemAt(`${node.pointer}/listen`) ?? problemAt(`${node.pointer}/timeout`);
    const timeout = node.task.timeout?.after;
    return <div className="fl-panel-form">
      {heading(t("flows.step.listen"))}
      <p className="fl-panel-lead">{t("flows.panel.listenLead")}</p>
      <div className="fl-field"><label htmlFor={`${node.pointer}-event`}>{t("flows.panel.listenEvent")}</label>
        <SelectControl id={`${node.pointer}-event`} disabled={!editable} value={String(filter.type ?? "")}
          onChange={(event) => replace({ ...node.task, listen: { to: { one: { with: { type: event.target.value } } } } } as FlowTask)}>
          <option value="" disabled>{t("flows.panel.listenChoose")}</option>
          {starters.map((starter) => <option key={starter.type} value={starter.type}>{eventName(starter.type, t, starter.description)}</option>)}
        </SelectControl>
      </div>
      <DurationField label={t("flows.panel.listenTimeout")} value={timeout ?? "P1D"} disabled={!editable} onChange={(after) => replace({ ...node.task, timeout: { after } } as FlowTask)}/>
      <p className="fl-field-hint">{t("flows.panel.listenTimeoutHint")}</p>
      {problem && <p className="fl-field-problem" role="note">{problem.message}</p>}
    </div>;
  }
  if (node.kind === "try") {
    return <div className="fl-panel-form">
      {heading(t("flows.step.try"))}
      <p className="fl-panel-lead">{t("flows.panel.tryLead")}</p>
      {problemAt(node.pointer) && <p className="fl-field-problem" role="note">{problemAt(node.pointer)!.message}</p>}
    </div>;
  }
  return <div className="fl-panel-form">{heading(node.name)}</div>;
}

const UNITS = { minutes: 60_000, hours: 3_600_000, days: 0 } as const;

/** A length of time as a number and a unit: minutes and hours are exact, days are natural days (GLB-032). */
function DurationField({ label, value, disabled, onChange }: { label: string; value: unknown; disabled: boolean; onChange(iso: string): void }) {
  const t = useT();
  const id = useId();
  const parts = durationParts(value) ?? { days: 0, ms: 3_600_000 };
  const unit: keyof typeof UNITS = parts.days && !parts.ms ? "days" : parts.ms % 3_600_000 === 0 && !parts.days ? "hours" : "minutes";
  const amount = unit === "days" ? parts.days : Math.round((parts.ms + parts.days * 86_400_000) / UNITS[unit]);
  const write = (count: number, chosen: keyof typeof UNITS) => onChange(chosen === "days" ? `P${count}D` : `PT${count}${chosen === "hours" ? "H" : "M"}`);
  return <div className="fl-field"><label htmlFor={id}>{label}</label>
    <div className="fl-pair">
      <input id={id} type="number" min={1} disabled={disabled} value={amount} onChange={(event) => { const count = Math.max(1, Math.round(Number(event.target.value) || 1)); write(count, unit); }}/>
      <SelectControl aria-label={t("flows.panel.unit")} disabled={disabled} value={unit} onChange={(event) => write(amount, event.target.value as keyof typeof UNITS)}>
        {(Object.keys(UNITS) as (keyof typeof UNITS)[]).map((each) => <option key={each} value={each}>{t(`flows.panel.unit.${each}`)}</option>)}
      </SelectControl>
    </div>
    <p className="fl-field-hint">{durationText(value, t)}</p>
  </div>;
}

const FIELD_TYPES = ["string", "number", "boolean"] as const;

/** The starter select's value for a flow on a schedule, which no event type can be. */
const TIMED = " schedule";
/** The starter select's value for a flow on its owner's agent's judgment (WA4). */
const JUDGED = " agent";
/** The starter select's value for a flow triggered by a signed incoming HTTP webhook (BP52 Step C). */
const INCOMING_WEBHOOK = " webhook";

type Starter = { condition?: string; window?: { hours?: number; until?: string } };

/** The agent starter: the condition in words, what the agent watches and the window to run in (WSA-027). */
function AgentStarter({ definition, starters, onChange }: { definition: FlowDocument; starters: FlowStarter[]; onChange(next: FlowDocument): void }) {
  const t = useT();
  const id = useId();
  const metadata = (definition.document.metadata ?? {}) as Record<string, unknown>;
  const starter = (metadata[AGENT_STARTER_KEY] ?? {}) as Starter;
  const filters = watchedFilters(definition);
  const setStarter = (next: Starter) => onChange({ ...definition, document: { ...definition.document, metadata: { ...metadata, [AGENT_STARTER_KEY]: next } } });
  const setFilters = (next: Record<string, unknown>[]) => onChange({ ...definition, schedule: { on: { any: next.map((filter) => ({ with: { ...filter, type: String(filter.type ?? "") } })) } } });
  const modules = [...new Set(starters.map((entry) => entry.module))];
  return <div className="fl-object">
    <p className="fl-field-hint">{t("flows.agentStarter.lead")}</p>
    <div className="fl-field">
      <label htmlFor={`${id}-condition`}>{t("flows.agentStarter.condition")}</label>
      <textarea id={`${id}-condition`} rows={3} value={starter.condition ?? ""} placeholder={t("flows.agentStarter.conditionPlaceholder")}
        onChange={(event) => setStarter({ ...starter, condition: event.target.value })}/>
    </div>
    <fieldset className="fl-object">
      <legend>{t("flows.agentStarter.watches")}</legend>
      {filters.map((filter, index) => <div key={index} className="fl-pair fl-watch">
        <SelectControl aria-label={t("flows.agentStarter.event")} value={String(filter.type ?? "")} onChange={(event) => setFilters(filters.map((each, at) => at === index ? { type: event.target.value } : each))}>
          <option value="">{t("flows.agentStarter.chooseEvent")}</option>
          {modules.map((module) => <optgroup key={module} label={moduleLabel(module)}>
            {starters.filter((entry) => entry.module === module).map((entry) => <option key={entry.type} value={entry.type}>{eventName(entry.type, t, entry.description)}</option>)}
          </optgroup>)}
        </SelectControl>
        <input aria-label={t("flows.agentStarter.subject")} placeholder={t("flows.agentStarter.subjectPlaceholder")} value={typeof filter.subject === "string" ? filter.subject : ""}
          onChange={(event) => setFilters(filters.map((each, at) => {
            if (at !== index) return each;
            const { subject: _subject, ...rest } = each;
            return event.target.value ? { ...rest, subject: event.target.value } : rest;
          }))}/>
        <button type="button" className="fl-icon-button" aria-label={t("flows.agentStarter.removeWatch")} onClick={() => setFilters(filters.filter((_each, at) => at !== index))}><X size={20}/></button>
      </div>)}
      <button type="button" className="fl-text-button" onClick={() => setFilters([...filters, { type: "" }])}><Plus size={16}/>{t("flows.agentStarter.addWatch")}</button>
    </fieldset>
    <div className="fl-field">
      <label htmlFor={`${id}-hours`}>{t("flows.agentStarter.window")}</label>
      <input id={`${id}-hours`} type="number" min={1} max={720} value={starter.window?.hours ?? ""} placeholder={t("flows.agentStarter.windowPlaceholder")}
        onChange={(event) => {
          const { hours: _hours, ...rest } = starter.window ?? {};
          const window = event.target.value ? { ...rest, hours: Number(event.target.value) } : rest;
          setStarter({ ...starter, ...(Object.keys(window).length ? { window } : { window: undefined }) });
        }}/>
      <p className="fl-field-hint">{t("flows.agentStarter.windowHint")}</p>
    </div>
  </div>;
}

function ChatStarterFields({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT(), id = useId();
  const me = useSession()?.principal?.user.id;
  const source = chatStarter(definition);
  const rooms = useLoaded(api.chatRooms, []);
  const conversation = source?.conversation ?? "";
  const room = useLoaded(() => conversation ? api.chatRoom(conversation) : Promise.resolve(undefined), [conversation]);
  const settings = validChatFilter(source?.settings) ? source.settings : {};
  const filter = definition.schedule && "on" in definition.schedule ? definition.schedule.on?.one?.with : undefined;
  const sender = (filter?.data as { sender?: string } | undefined)?.sender ?? "";
  const selected = room.value?.id === conversation ? room.value : undefined;
  const pairs = useLoaded(() => selected?.kind === "space" && !selected.encrypted
    ? api.pairedChannels(conversation) : Promise.resolve(undefined), [conversation, selected?.kind, selected?.encrypted]);
  const channels = pairs.value?.conversation === conversation ? pairs.value.channels : [];
  const mentionable = source?.channelPair ? [] : selected?.mentionableConnectors ?? [];
  function change(nextRoom: string, nextSender: string, contains: string, mention: string) {
    const { chatMessage: _previous, ...metadata } = definition.document.metadata ?? {};
    if (contains || mention) metadata.chatMessage = { ...(contains && { contains }), ...(mention && { mention }) };
    const { conversation: _room, sender: _sender, ...rest } = (filter?.data ?? {}) as Record<string, unknown>;
    const data = { ...(nextRoom === conversation && rest), ...(nextRoom && { conversation: nextRoom }), ...(nextSender && { sender: nextSender }) };
    const next = { ...(nextRoom === conversation && filter), type: chatMessageCreated, data };
    onChange({ ...definition, document: { ...definition.document, metadata }, schedule: { on: { one: { with: next } } } });
  }
  return <>
    <div className="fl-field"><label htmlFor={id + "-room"}>{t("flows.chat.conversation")}</label>
      <SelectControl id={id + "-room"} value={conversation} onChange={e => change(e.target.value, "", e.target.value ? settings.contains ?? "" : "", "")}>
        <option value="">{t("flows.chat.anyRoom")}</option>
        {conversation && !rooms.value?.some(r => r.id === conversation) && <option value={conversation}>{conversation}</option>}
        {rooms.value?.filter(r => !r.encrypted).map(r => <option key={r.id} value={r.id}>{r.name || r.people.filter(p => p.id !== me).map(p => p.name).join(", ") || t("flows.chat.self")}</option>)}
      </SelectControl></div>
    <div className="fl-field"><label htmlFor={id + "-sender"}>{t("flows.chat.sender")}</label>
      <SelectControl id={id + "-sender"} disabled={!conversation} value={sender} onChange={e => {
        const chosen = e.target.value;
        change(conversation, chosen, settings.contains ?? "", channels.some(channel => channel.id === chosen) ? "" : settings.mention ?? "");
      }}>
        <option value="">{t("flows.panel.any")}</option>
        {sender && !selected?.people.some(p => p.id === sender) && !channels.some(channel => channel.id === sender) &&
          <option value={sender}>{source?.channelPair ? t("flows.chat.unavailableChannel") : sender}</option>}
        {channels.length > 0 && <optgroup label={t("flows.chat.pairedChannels")}>{channels.map(channel =>
          <option key={channel.id} value={channel.id}>{channel.name}</option>)}</optgroup>}
        {selected?.people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </SelectControl></div>
    <div className="fl-field"><label htmlFor={id + "-words"}>{t("flows.chat.contains")}</label>
      <input id={id + "-words"} disabled={!conversation} value={settings.contains ?? ""}
        onChange={e => change(conversation, sender, e.target.value, settings.mention ?? "")}/></div>
    <div className="fl-field"><label htmlFor={id + "-mention"}>{t("flows.chat.mention")}</label>
      <SelectControl id={id + "-mention"} disabled={!conversation || Boolean(source?.channelPair && !settings.mention)}
        aria-describedby={source?.channelPair ? id + "-mention-help" : undefined} value={settings.mention ?? ""} onChange={e => change(conversation, sender, settings.contains ?? "", e.target.value)}>
        <option value="">{t("flows.panel.any")}</option>
        {settings.mention && !mentionable.some(app => app.id === settings.mention) && <option value={settings.mention}>{settings.mention}</option>}
        {mentionable.map(app => <option key={app.id} value={app.id}>{app.name}</option>)}
      </SelectControl>
      {source?.channelPair && <p className="fl-field-hint" id={id + "-mention-help"}>{t("flows.chat.pairedMentionHint")}</p>}
    </div>
  </>;
}

function ReactionStarterFields({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT();
  const rooms = useLoaded(api.chatRooms, []);
  const filter = definition.schedule!.on!.one!.with;
  const data = (filter.data ?? {}) as Record<string, string>;
  function change(field: string, value: string) {
    const next = { ...data };
    if (value) next[field] = value; else delete next[field];
    onChange({ ...definition, schedule: { on: { one: { with: { ...filter, data: next } } } } });
  }
  return <div className="fl-object">
    <label className="fl-field">{t("flows.reaction.emoji")}<input value={data.emoji ?? ""} onChange={e => change("emoji", e.target.value)}/></label>
    <label className="fl-field">{t("flows.reaction.conversation")}<SelectControl value={data.conversation ?? ""} onChange={e => change("conversation", e.target.value)}>
      <option value="">{t("flows.reaction.allRooms")}</option>
      {rooms.value?.filter(room => !room.encrypted).map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
    </SelectControl></label>
  </div>;
}

function FolderStarterField({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT();
  const filter = definition.schedule!.on!.one!.with;
  const value = filter.subject ?? (filter.data as { folder?: string } | undefined)?.folder;
  const select = (subject: string) => onChange({ ...definition, schedule: { on: { one: { with: { type: filter.type, subject } } } } });
  return <DriveField target="folder" label={t("flows.folder.container")} required value={value}
    onChange={next => select(typeof next === "string" ? next : "")}/>;
}

function CalendarOffsetFields({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT();
  const calendars = useLoaded(api.calendars, []);
  const value: CalendarOffset = { calendar: "", anchor: "start", minutes: -15, ...(definition.document.metadata?.calendarOffset as Partial<CalendarOffset> | undefined) };
  const storedSubject = definition.schedule?.on?.one?.with.subject;
  const subject = storedSubject === undefined ? undefined : String(storedSubject);
  const change = (fields: Partial<CalendarOffset>) => onChange(withCalendarOffset(definition, { ...value, ...fields }, subject));
  return <div className="fl-object">
    <label className="fl-field">{t("flows.offset.calendar")}<SelectControl value={value.calendar} onChange={(event) => change({ calendar: event.target.value })}>
      <option value="">{t("flows.panel.choose")}</option>
      {calendars.value?.filter(calendar => calendar.access !== "freeBusy").map(calendar => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
    </SelectControl></label>
    {Boolean(calendars.error) && <p className="fl-field-problem" role="note">{errorText(calendars.error)}</p>}
    <label className="fl-field">{t("flows.offset.scope")}<SelectControl value={subject === undefined ? "all" : "one"}
      onChange={(event) => onChange(withCalendarOffset(definition, value, event.target.value === "all" ? undefined : ""))}>
      <option value="all">{t("flows.offset.all")}</option><option value="one">{t("flows.offset.one")}</option>
    </SelectControl></label>
    {subject !== undefined && <label className="fl-field">{t("flows.offset.event")}<input value={subject}
      onChange={(event) => onChange(withCalendarOffset(definition, value, event.target.value.trim()))}/></label>}
    <label className="fl-field">{t("flows.offset.anchor")}<SelectControl value={value.anchor} onChange={(event) => change({ anchor: event.target.value as CalendarOffset["anchor"] })}>
      <option value="start">{t("flows.offset.start")}</option><option value="end">{t("flows.offset.end")}</option>
    </SelectControl></label>
    <label className="fl-field">{t("flows.offset.direction")}<SelectControl value={value.minutes <= 0 ? "before" : "after"} onChange={(event) => change({ minutes: (event.target.value === "before" ? -1 : 1) * (Math.abs(value.minutes) || 1) })}>
      <option value="before">{t("flows.offset.before")}</option><option value="after">{t("flows.offset.after")}</option>
    </SelectControl></label>
    <label className="fl-field">{t("flows.offset.minutes")}<input type="number" min={0} step={1} value={Math.abs(value.minutes)} onChange={(event) => {
      const minutes = Number(event.target.value);
      if (Number.isSafeInteger(minutes) && minutes >= 0) change({ minutes: (value.minutes > 0 ? 1 : -1) * minutes });
    }}/></label>
  </div>;
}

function MentionStarterFields({ definition, onChange }: Pick<PanelProps, "definition" | "onChange">) {
  const t = useT(), id = useId();
  const sources = useLoaded(api.mentionSources, []);
  const selected = ownMentionSource(definition);
  const change = (target: string, contains: string) => onChange({ ...definition, document: { ...definition.document,
    metadata: { ...definition.document.metadata, ownMention: { target, ...(contains && { contains }) } } } });
  return <>
    <div className="fl-field"><label htmlFor={id}>{t("flows.chat.linkedConversation")}</label>
      <SelectControl id={id} value={selected?.target ?? ""} onChange={e => change(e.target.value, "")}>
        <option value="">{t("flows.chat.chooseLinked")}</option>
        {sources.value?.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
      </SelectControl>
      <p className="fl-field-hint">{t("flows.chat.ownMentionsOnly")}</p>
    </div>
    <div className="fl-field"><label htmlFor={id + "-words"}>{t("flows.chat.contains")}</label>
      <input id={id + "-words"} maxLength={512} disabled={!selected} value={selected?.contains ?? ""}
        onChange={e => change(selected?.target ?? "", e.target.value)}/>
    </div>
  </>;
}

type ScheduleMode = "daily" | "weekdays" | "weekly" | "monthly" | "custom" | "every" | "after";
const SCHEDULE_MODES: ScheduleMode[] = ["daily", "weekdays", "weekly", "monthly", "custom", "every", "after"];
const WEEKDAYS = ["1", "2", "3", "4", "5", "6", "0"] as const;
const DAYS_OF_MONTH = Array.from({ length: 28 }, (_, index) => String(index + 1));

function browserTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}
function fallbackZones(): string[] {
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
    if (supported?.length) return supported;
  } catch { /* fall through */ }
  return ["UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Asia/Tokyo", "Asia/Shanghai"];
}
function pad2(value: number) { return String(value).padStart(2, "0"); }

function parseScheduleState(schedule: { cron?: string; every?: unknown; after?: unknown } | undefined): {
  mode: ScheduleMode; time: string; weekday: string; monthDay: string; cron: string;
} {
  if (schedule?.every !== undefined) return { mode: "every", time: "09:00", weekday: "1", monthDay: "1", cron: "0 9 * * 1-5" };
  if (schedule?.after !== undefined) return { mode: "after", time: "09:00", weekday: "1", monthDay: "1", cron: "0 9 * * 1-5" };
  const cron = typeof schedule?.cron === "string" ? schedule.cron.trim() : "0 9 * * 1-5";
  const parts = cron.split(/\s+/);
  if (parts.length === 5 && /^\d{1,2}$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1])) {
    const minute = Number(parts[0]);
    const hour = Number(parts[1]);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const time = `${pad2(hour)}:${pad2(minute)}`;
      if (parts[2] === "*" && parts[3] === "*" && parts[4] === "*") return { mode: "daily", time, weekday: "1", monthDay: "1", cron };
      if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1-5") return { mode: "weekdays", time, weekday: "1", monthDay: "1", cron };
      if (parts[2] === "*" && parts[3] === "*" && /^[0-7]$/.test(parts[4])) return { mode: "weekly", time, weekday: parts[4] === "7" ? "0" : parts[4], monthDay: "1", cron };
      if (/^([1-9]|1\d|2[0-8])$/.test(parts[2]) && parts[3] === "*" && parts[4] === "*") return { mode: "monthly", time, weekday: "1", monthDay: parts[2], cron };
    }
  }
  return { mode: "custom", time: "09:00", weekday: "1", monthDay: "1", cron };
}

function buildCron(mode: Exclude<ScheduleMode, "custom" | "every" | "after">, time: string, weekday: string, monthDay: string): string {
  const [rawHour = "9", rawMinute = "0"] = time.split(":");
  const hour = Math.max(0, Math.min(23, Number(rawHour) || 0));
  const minute = Math.max(0, Math.min(59, Number(rawMinute) || 0));
  if (mode === "daily") return `${minute} ${hour} * * *`;
  if (mode === "weekdays") return `${minute} ${hour} * * 1-5`;
  if (mode === "weekly") return `${minute} ${hour} * * ${weekday}`;
  return `${minute} ${hour} ${monthDay} * *`;
}

/** Zoned schedule trigger form (G4, FLW-BP-001): recurrence or 5-field cron, IANA time zone, DST & missed-run policy, and live preview. */
function ScheduleStarterFields({ definition, activeSchedule, editable, onChange }: Pick<PanelProps, "definition" | "activeSchedule" | "editable" | "onChange">) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const schedule = definition.schedule as { cron?: string; every?: unknown; after?: unknown } | undefined;
  const metadata = (definition.document.metadata ?? {}) as Record<string, unknown>;
  const settings = ((metadata[FLOW_SCHEDULE_METADATA] && typeof metadata[FLOW_SCHEDULE_METADATA] === "object")
    ? metadata[FLOW_SCHEDULE_METADATA] : {}) as FlowScheduleSettings;
  const parsed = parseScheduleState(schedule);
  const [customMode, setCustomMode] = useState(false);
  const mode: ScheduleMode = customMode && schedule?.cron !== undefined ? "custom" : parsed.mode;
  const dst: DstPolicy = { skipped: settings.dst?.skipped === "shiftForward" ? "shiftForward" : "skip", repeated: settings.dst?.repeated === "later" ? "later" : "earlier" };
  const expired: "cancel" | "keep" = settings.expired === "keep" ? "keep" : "cancel";
  const timeZone = settings.timeZone ?? "";

  const loadedZones = useLoaded(() => api.timeZones(), []);
  const zones = useMemo(() => {
    const base = loadedZones.value?.zones?.length ? loadedZones.value.zones : fallbackZones();
    const list = new Set<string>([browserTimeZone(), ...base]);
    if (timeZone) list.add(timeZone);
    return [...list].sort();
  }, [loadedZones.value, timeZone]);

  const preview = useLoaded(
    () => schedule?.cron
      ? api.previewSchedule({ cron: schedule.cron, ...(timeZone ? { timeZone } : {}), dst, count: 3 })
      : Promise.resolve(undefined),
    [schedule?.cron, timeZone, dst.skipped, dst.repeated],
  );

  const write = (nextSchedule: FlowDocument["schedule"], nextSettings: FlowScheduleSettings) => {
    const cleaned: FlowScheduleSettings = {
      ...(nextSettings.timeZone ? { timeZone: nextSettings.timeZone } : {}),
      ...(nextSettings.dst ? { dst: nextSettings.dst } : {}),
      ...(nextSettings.calendar ? { calendar: nextSettings.calendar } : {}),
      ...(nextSettings.expired ? { expired: nextSettings.expired } : {}),
    };
    const nextMeta = { ...metadata };
    if (Object.keys(cleaned).length) nextMeta[FLOW_SCHEDULE_METADATA] = cleaned;
    else delete nextMeta[FLOW_SCHEDULE_METADATA];
    onChange({
      ...definition,
      document: { ...definition.document, metadata: nextMeta },
      schedule: nextSchedule,
    });
  };

  const changeMode = (nextMode: ScheduleMode) => {
    if (nextMode === "every") {
      setCustomMode(false);
      const { calendar: _cal, ...withoutCal } = settings;
      write({ every: typeof schedule?.every === "string" ? schedule.every : "PT1H" }, withoutCal);
      return;
    }
    if (nextMode === "after") {
      setCustomMode(false);
      const { calendar: _cal, ...withoutCal } = settings;
      write({ after: typeof schedule?.after === "string" ? schedule.after : "PT1H" }, withoutCal);
      return;
    }
    if (nextMode === "custom") {
      setCustomMode(true);
      write({ cron: parsed.cron }, settings);
      return;
    }
    setCustomMode(false);
    write({ cron: buildCron(nextMode, parsed.time, parsed.weekday, parsed.monthDay) }, settings);
  };

  const isCron = mode !== "every" && mode !== "after";
  return <div className="fl-object fl-schedule-form">
    <div className="fl-field">
      <label htmlFor={`${id}-mode`}>{t("flows.schedule.recurrence")}</label>
      <SelectControl id={`${id}-mode`} value={mode} onChange={(event) => changeMode(event.target.value as ScheduleMode)}>
        {SCHEDULE_MODES.map((entry) => <option key={entry} value={entry}>{t(`flows.schedule.mode.${entry}`)}</option>)}
      </SelectControl>
    </div>
    {mode !== "custom" && isCron && <div className="fl-pair">
      <div className="fl-field">
        <label htmlFor={`${id}-time`}>{t("flows.schedule.time")}</label>
        <input id={`${id}-time`} type="time" value={parsed.time} onChange={(event) => {
          if (event.target.value) write({ cron: buildCron(mode, event.target.value, parsed.weekday, parsed.monthDay) }, settings);
        }}/>
      </div>
      {mode === "weekly" && <div className="fl-field">
        <label htmlFor={`${id}-weekday`}>{t("flows.schedule.weekday")}</label>
        <SelectControl id={`${id}-weekday`} value={parsed.weekday} onChange={(event) => write({ cron: buildCron("weekly", parsed.time, event.target.value, parsed.monthDay) }, settings)}>
          {WEEKDAYS.map((day) => <option key={day} value={day}>{t(`flows.schedule.day.${day}`)}</option>)}
        </SelectControl>
      </div>}
      {mode === "monthly" && <div className="fl-field">
        <label htmlFor={`${id}-monthday`}>{t("flows.schedule.dayOfMonth")}</label>
        <SelectControl id={`${id}-monthday`} value={parsed.monthDay} onChange={(event) => write({ cron: buildCron("monthly", parsed.time, parsed.weekday, event.target.value) }, settings)}>
          {DAYS_OF_MONTH.map((day) => <option key={day} value={day}>{day}</option>)}
        </SelectControl>
      </div>}
    </div>}
    {isCron && <div className="fl-field">
      <label htmlFor={`${id}-cron`}>{t("flows.schedule.cron")}</label>
      <input id={`${id}-cron`} value={schedule?.cron ?? ""} placeholder="0 9 * * 1-5" onChange={(event) => {
        setCustomMode(true);
        write({ cron: event.target.value }, settings);
      }}/>
      <p className="fl-field-hint">{t("flows.schedule.cronHint")}</p>
    </div>}
    {mode === "every" && <DurationField label={t("flows.schedule.everyLabel")} value={schedule?.every ?? "PT1H"} disabled={!editable}
      onChange={(every) => write({ every }, settings)}/>}
    {mode === "after" && <DurationField label={t("flows.schedule.afterLabel")} value={schedule?.after ?? "PT1H"} disabled={!editable}
      onChange={(after) => write({ after }, settings)}/>}
    <div className="fl-field">
      <label htmlFor={`${id}-zone`}>{t("flows.schedule.timeZone")}</label>
      <SelectControl id={`${id}-zone`} value={timeZone} onChange={(event) => write(definition.schedule, { ...settings, timeZone: event.target.value || undefined })}>
        <option value="">{t("flows.starter.scheduleOwnZone")}</option>
        {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
      </SelectControl>
    </div>
    <div className="fl-field">
      <label htmlFor={`${id}-dst-skipped`}>{t("flows.schedule.dstSkipped")}</label>
      <SelectControl id={`${id}-dst-skipped`} value={dst.skipped} onChange={(event) => write(definition.schedule, { ...settings, dst: { ...dst, skipped: event.target.value as DstPolicy["skipped"] } })}>
        <option value="skip">{t("flows.schedule.dstSkipped.skip")}</option>
        <option value="shiftForward">{t("flows.schedule.dstSkipped.shiftForward")}</option>
      </SelectControl>
    </div>
    <div className="fl-field">
      <label htmlFor={`${id}-dst-repeated`}>{t("flows.schedule.dstRepeated")}</label>
      <SelectControl id={`${id}-dst-repeated`} value={dst.repeated} onChange={(event) => write(definition.schedule, { ...settings, dst: { ...dst, repeated: event.target.value as DstPolicy["repeated"] } })}>
        <option value="earlier">{t("flows.schedule.dstRepeated.earlier")}</option>
        <option value="later">{t("flows.schedule.dstRepeated.later")}</option>
      </SelectControl>
    </div>
    <div className="fl-field">
      <label htmlFor={`${id}-expired`}>{t("flows.schedule.expired")}</label>
      <SelectControl id={`${id}-expired`} value={expired} onChange={(event) => write(definition.schedule, { ...settings, expired: event.target.value as "cancel" | "keep" })}>
        <option value="cancel">{t("flows.schedule.expired.cancel")}</option>
        <option value="keep">{t("flows.schedule.expired.keep")}</option>
      </SelectControl>
    </div>
    {activeSchedule?.next && <p className="fl-schedule-next" role="status">
      {t("flows.schedule.nextActive", { local: activeSchedule.next.occurrence, zone: activeSchedule.timeZone })}
    </p>}
    {isCron && preview.value && preview.value.occurrences.length > 0 && <div className="fl-schedule-preview" aria-label={t("flows.schedule.previewTitle")}>
      <p className="fl-field-hint"><strong>{t("flows.schedule.previewTitle")}</strong> ({preview.value.timeZone})</p>
      <ul>
        {preview.value.occurrences.slice(0, 3).map((item, index) => <li key={index}>
          <span>{item.shownAs ?? item.occurrence}</span>
          {item.at && <span className="fl-field-hint"> · {formatWhen(Date.parse(item.at), locale)}</span>}
          {item.applied !== "exact" && <span className="fl-badge">{t(`flows.schedule.applied.${item.applied}`)}</span>}
        </li>)}
      </ul>
    </div>}
    {isCron && Boolean(preview.error) && <p className="fl-field-problem" role="note">{errorText(preview.error)}</p>}
  </div>;
}

function StarterPanel({ file, definition, starters, editable, onChange, findings, activeSchedule }: PanelProps) {
  const t = useT();
  const schedule = definition.schedule as { cron?: string; on?: { one?: { with?: Record<string, unknown> } } } | undefined;
  const filter = schedule?.on?.one?.with;
  const timed = isTimed(definition);
  const judged = startsOnAgent(definition);
  const webhook = startsOnIncomingWebhook(definition);
  const type = judged ? JUDGED : webhook ? INCOMING_WEBHOOK : timed ? TIMED : filter?.type as string | undefined;
  const starter = starters.find((entry) => entry.type === type);
  const input = definition.input?.schema?.document as Schema | undefined;
  const properties = (input?.properties ?? {}) as Record<string, Schema>;
  const { names, rememberRename } = useFieldOrder(Object.keys(properties));
  const fields = names.map((name): [string, Schema] => [name, properties[name]]);
  const required = (input?.required ?? []) as string[];
  const problem = findings.find((finding) => finding.pointer?.startsWith("/schedule") || finding.pointer?.startsWith("/document/metadata/schedule") || finding.pointer?.startsWith(`/document/metadata/${AGENT_STARTER_KEY}`) || finding.pointer?.startsWith(`/document/metadata/${INCOMING_WEBHOOK_STARTER_KEY}`) || finding.pointer === "/input" || finding.pointer?.startsWith("/input/") || finding.pointer?.startsWith("/document/metadata/chatMessage") || finding.pointer?.startsWith("/document/metadata/ownMention"));
  const nameTaken = (next: string) => fields.some(([key]) => key === next);
  const setInput = (properties: [string, Schema][], needed: string[]) => onChange({
    ...definition, input: { schema: { format: "json", document: { type: "object", properties: Object.fromEntries(properties), required: needed.filter((name) => properties.some(([key]) => key === name)) } } },
  });
  const [choosing, setChoosing] = useState(false);
  const selectStarter = (value: string) => {
    if (value === " event") { setChoosing(true); return; }
    if (!editable || value === type) return;
    const next = { ...definition };
    // Only the agent starter keeps a condition beside the events it watches.
    const { [AGENT_STARTER_KEY]: _agent, [INCOMING_WEBHOOK_STARTER_KEY]: _webhook, chatMessage: _chat, ownMention: _mention, sheetRange: _range, calendarOffset: _offset, [FLOW_SCHEDULE_METADATA]: _scheduleMeta, ...metadata } = (definition.document.metadata ?? {}) as Record<string, unknown>;
    next.document = { ...definition.document, metadata };
    if (value === JUDGED) {
      next.schedule = { on: { any: [] } };
      next.document = { ...next.document, metadata: { ...metadata, [AGENT_STARTER_KEY]: { condition: "" } } };
      delete next.input;
    } else if (value === INCOMING_WEBHOOK) {
      delete next.schedule;
      next.document = { ...next.document, metadata: { ...metadata, [INCOMING_WEBHOOK_STARTER_KEY]: { enabled: true } } };
      if (!next.input) next.input = { schema: { format: "json", document: { type: "object", properties: {} } } };
    } else if (value === TIMED) {
      next.schedule = { cron: "0 9 * * 1-5" };
      next.document = { ...next.document, metadata: { ...metadata, [FLOW_SCHEDULE_METADATA]: { timeZone: browserTimeZone(), dst: { skipped: "skip", repeated: "earlier" }, expired: "cancel" } } };
      delete next.input;
    } else if (value) { next.schedule = { on: { one: { with: { type: value } } } }; delete next.input; } else delete next.schedule;
    onChange(next);
  };
  return <div className="fl-panel-form">
    <div className="fl-panel-head"><h2><span className="fl-card-icon" aria-hidden><MarkIcon mark={starterMark(definition, t)} size={24}/></span>{t("flows.chart.starter")}</h2></div>
    <fieldset disabled={!editable}>
      <legend className="sr-only">{t("flows.chart.starter")}</legend>
      <div className="fl-field">
        <label htmlFor="fl-starter">{t("flows.panel.starterKind")}</label>
        <SelectControl id="fl-starter" value={type ?? ""} onChange={event => selectStarter(event.target.value)}>
          <option value="">{t("flows.starter.manual")}</option>
          <option value={TIMED}>{t("flows.starter.schedule")}</option>
          <option value=" event">{t("flows.catalog.event")}</option>
          <option value={INCOMING_WEBHOOK}>{t("flows.starter.incomingWebhook")}</option>
          <option value={JUDGED}>{t("flows.starter.agent")}</option>
          {type && filter && <option value={type}>{eventName(type, t, starter?.description)}</option>}
        </SelectControl>
        {filter && <button type="button" className="fl-text-button" onClick={() => setChoosing(true)}>{t("flows.catalog.changeEvent")}</button>}
        {choosing && <Modal className="fl-io-modal" labelledBy="fl-event-title" onClose={() => setChoosing(false)}>
          <div className="fl-add-head">
            <h2 id="fl-event-title">{t("flows.catalog.event")}</h2>
            <button type="button" className="fl-icon-button" aria-label={t("flows.add.close")} onClick={() => setChoosing(false)}><X size={20}/></button>
          </div>
          <CapabilityPicker starters={starters} onChoose={entry => { selectStarter(entry.id); setChoosing(false); }}/>
        </Modal>}
        {starter && <details className="fl-field-hint">
          <summary>{t("flows.panel.eventDetails")}</summary>
          <p>{starter.description}</p>
          <code>{starter.type}</code>
        </details>}
        {timed && <p className="fl-field-hint">{scheduleLine(definition, t)}</p>}
        {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
      </div>
      {timed && <ScheduleStarterFields definition={definition} activeSchedule={activeSchedule} editable={editable} onChange={onChange}/>}
      {judged && <AgentStarter definition={definition} starters={starters} onChange={onChange}/>}
      {type === TABLE_RECORD_ADDED && <div className="fl-object">
        <p className="fl-field-hint">{t("flows.table.starterLead")}</p>
        <TableChoice key={(filter?.data as TableValue | undefined)?.file} value={(filter?.data ?? {}) as TableValue} onChange={(next) => {
          const data = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined));
          onChange({ ...definition, schedule: { on: { one: { with: { type: TABLE_RECORD_ADDED, ...(Object.keys(data).length ? { data } : {}) } } } } });
        }}/>
      </div>}
      {type === chatMessageCreated && <ChatStarterFields definition={definition} onChange={onChange}/>}
      {type === ownMentionReceived && <MentionStarterFields definition={definition} onChange={onChange}/>}
      {isReactionEvent(type) && <ReactionStarterFields definition={definition} onChange={onChange}/>}
      {isFolderItemEvent(type) && <FolderStarterField definition={definition} onChange={onChange}/>}
      {isSheetRangeEvent(type) && <SheetRangeFields key={String(filter?.subject ?? "")} definition={definition} onChange={onChange}/>}
      {type === calendarOccurrenceDue.type && <CalendarOffsetFields definition={definition} onChange={onChange}/>}
      {starter && type !== TABLE_RECORD_ADDED && !isReactionEvent(type) && !isFolderItemEvent(type) && !isSheetRangeEvent(type) && type !== calendarOccurrenceDue.type && type !== chatMessageCreated && type !== ownMentionReceived && <div className="fl-object">
        <p className="fl-field-hint">{t("flows.panel.filterLead")}</p>
        {Object.entries(((starter.data as Schema).properties ?? {}) as Record<string, Schema>).filter(([, schema]) => ["string", "number", "boolean"].some((kind) => typesOf(schema).includes(kind))).map(([field]) => {
          const data = (filter?.data ?? {}) as Record<string, unknown>;
          const update = (value: unknown) => {
            const next = withFields(data, { [field]: value || undefined });
            onChange({ ...definition, schedule: { on: { one: { with: { type: starter.type, ...(Object.keys(next).length ? { data: next } : {}) } } } } });
          };
          if (starter.type.startsWith("files.file.") && (field === "id" || field === "parentId")) {
            const target = field === "parentId" ? "folder" : "entry";
            return <DriveField key={field} target={target} label={driveLabel(target, field, t)} value={data[field]} onChange={update}/>;
          }
          return <div key={field} className="fl-field">
            <label htmlFor={`fl-filter-${field}`}>{inputLabel(starter.type + "." + field, field)}</label>
            <input id={`fl-filter-${field}`} value={data[field] === undefined ? "" : String(data[field])} placeholder={t("flows.panel.any")} onChange={event => update(event.target.value)}/>
          </div>;
        })}
      </div>}
      {!type && <div className="fl-object">
        <p className="fl-field-hint">{t("flows.panel.valuesLead")}</p>
        {fields.map(([name, schema], index) => <div key={index} className="fl-pair fl-manual-input">
          <FieldName label={t("flows.panel.valueName")} name={name} taken={nameTaken}
            rename={next => {
              rememberRename(name, next);
              setInput(fields.map(([key, value], at) => [at === index ? next : key, value]), required.map(each => each === name ? next : each));
            }}/>
          <SelectControl aria-label={t("flows.panel.valueType")} value={typesOf(schema)[0] ?? "string"} onChange={(event) => setInput(fields.map(([key, value], at) => [key, at === index ? { ...value, type: event.target.value } : value]), required)}>
            {FIELD_TYPES.map((kind) => <option key={kind} value={kind}>{t(`flows.type.${kind}`)}</option>)}
          </SelectControl>
          <label className="fl-check"><input type="checkbox" checked={required.includes(name)} onChange={(event) => setInput(fields, event.target.checked ? [...required, name] : required.filter((each) => each !== name))}/>{t("flows.panel.required")}</label>
          <button type="button" className="fl-icon-button" aria-label={t("flows.panel.removeField", { name })} onClick={() => setInput(fields.filter((_each, at) => at !== index), required)}><X size={20}/></button>
        </div>)}
        <button type="button" className="fl-text-button" onClick={() => {
          let index = fields.length + 1;
          while (nameTaken(`value${index}`)) index += 1;
          setInput([...fields, [`value${index}`, { type: "string" }]], required);
        }}><Plus size={16}/>{t("flows.panel.addValue")}</button>
      </div>}
      {!type && <AgentOffer definition={definition} onChange={onChange}/>}
    </fieldset>
    {webhook && <IncomingWebhookPanel file={file} definition={definition} editable={editable} onChange={onChange}/>}
  </div>;
}
