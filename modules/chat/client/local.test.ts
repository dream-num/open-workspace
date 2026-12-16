import assert from "node:assert/strict";
import { test } from "node:test";
import { chatStorage, prepareChatDraft } from "./local.ts";
import type { ComposerDraft } from "./mentions.ts";

test("only the composing person in the same organization restores drafts and queued messages", (context) => {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  const draft = { text: "private draft", picked: [] };
  const entry = { id: "offline-message", conversation: "space", thread: "root", at: 100, text: "queued" };
  values.set("open-workspace.chat.drafts", JSON.stringify({ "space/root": draft }));
  values.set("open-workspace.chat.outbox", JSON.stringify([entry]));
  const ada = chatStorage("acme", "ada");
  assert.equal(ada.drafts.get("space", "root"), undefined);
  assert.deepEqual(ada.outbox.all(), []);

  ada.drafts.set("space", "root", draft);
  ada.outbox.put(entry);
  assert.equal(ada.drafts.get("space"), undefined);
  assert.deepEqual(ada.outbox.of("space"), []);
  for (const other of [chatStorage("acme", "grace"), chatStorage("studio", "ada")]) {
    assert.equal(other.drafts.get("space", "root"), undefined);
    assert.deepEqual(other.outbox.of("space", "root"), []);
    other.drafts.clear("space", "root");
    other.outbox.remove(entry.id);
  }
  const restored = chatStorage("acme", "ada");
  assert.deepEqual(restored.drafts.get("space", "root"), draft);
  assert.deepEqual(restored.outbox.of("space", "root"), [entry]);
  restored.outbox.failed(entry.id);
  assert.deepEqual(restored.outbox.of("space", "root"), [{ ...entry, failed: true }]);
  restored.drafts.clear("space", "root");
  restored.outbox.remove(entry.id);
  ada.outbox.failed(entry.id); // The original send failed after the timeline had confirmed it.
  assert.deepEqual(ada.outbox.all(), []);
  assert.equal(ada.drafts.get("space", "root"), undefined);

  assert.equal(ada.splitPane.get(), true);
  ada.splitPane.set(false);
  assert.equal(chatStorage("acme", "ada").splitPane.get(), false);
  assert.equal(chatStorage("acme", "grace").splitPane.get(), true);
  assert.equal(chatStorage("studio", "ada").splitPane.get(), true);

  assert.equal(ada.splitPane.share(), 0.46);
  ada.splitPane.setShare(0.38);
  assert.equal(chatStorage("acme", "ada").splitPane.share(), 0.38);
  assert.equal(chatStorage("acme", "grace").splitPane.share(), 0.46);
  assert.equal(chatStorage("studio", "ada").splitPane.share(), 0.46);
  ada.splitPane.resetShare();
  assert.equal(ada.splitPane.share(), 0.46);
  assert.equal(ada.splitPane.get(), false);

  // A previous microphone mode must not affect a draft or reappear as a composer preference.
  const legacyMode = `open-workspace.chat.microphone.${ada.scope}`;
  values.set(legacyMode, JSON.stringify("message"));
  assert.equal(ada.voiceMode.get(), "record");
  ada.voiceMode.set("dictate");
  assert.equal(chatStorage("acme", "ada").voiceMode.get(), "dictate");
  assert.equal(chatStorage("acme", "grace").voiceMode.get(), "record");
  assert.equal(chatStorage("studio", "ada").voiceMode.get(), "record");
  const suggestion = { workspace: "acme", user: "ada", conversation: "private", thread: "request", revision: "rev1", text: "Draft reply" };
  ada.drafts.set("private", "request", { text: "My existing draft", picked: [], quote: "original" });
  assert.equal(prepareChatDraft(suggestion), "/chat/c/private/t/request");
  assert.equal(ada.drafts.get("private", "request")?.text, "My existing draft\n\nDraft reply");
  ada.drafts.set("private", "request", { text: "My edited reply", picked: [], quote: "original" });
  prepareChatDraft(suggestion);
  assert.equal(ada.drafts.get("private", "request")?.text, "My edited reply");
  assert.equal(ada.drafts.get("private", "request")?.quote, "original");
  assert.equal(chatStorage("acme", "grace").drafts.get("private", "request"), undefined);
  assert.equal(ada.outbox.all().some(item => item.conversation === "private"), false);
  assert.equal(values.get(legacyMode), JSON.stringify("message"));
});

const ref = (id: string) => ({ kind: "person" as const, id, resource: { workspace: "acme", type: "chat.conversation", id: "space" } });

test("speech put into a draft keeps the mentions chosen before and after it (VOI-002, CHAT-011)", async () => {
  const { spokenInto } = await import("./mentions.ts");
  const grace = { ref: ref("grace"), start: 0, length: 6 };
  const bob = { ref: ref("bob"), start: 11, length: 4 };
  const draft = { text: "@Grace and @Bob", picked: [grace, bob] };
  // Said at the end, in the middle, and over a selection that held the second name.
  assert.deepEqual(spokenInto(draft, "@Grace and @Bob please review"), { text: "@Grace and @Bob please review", picked: [grace, bob] });
  assert.deepEqual(spokenInto(draft, "@Grace, as agreed, and @Bob"), { text: "@Grace, as agreed, and @Bob", picked: [grace, { ...bob, start: 23 }] });
  assert.deepEqual(spokenInto(draft, "@Grace and everyone else"), { text: "@Grace and everyone else", picked: [grace] });
  assert.deepEqual(spokenInto({ text: "", picked: [] }, "Ship on Friday."), { text: "Ship on Friday.", picked: [] });
  assert.deepEqual(spokenInto(draft, draft.text), draft);
});

test("a range from before the edit decides which identical mention survives", async () => {
  const { applyInput, editMessage, readDraft, replaceText } = await import("./mentions.ts");
  const first = { ref: ref("grace"), start: 3, length: 4 };
  const second = { ref: ref("other"), start: 8, length: 4 };
  const draft = { text: "🎉 @Lee @Lee", picked: [first, second] };
  assert.deepEqual(applyInput(draft, draft.text, 7, { start: 3, end: 7, type: "insertFromPaste" }).picked, [second]);
  assert.deepEqual(applyInput(draft, "🎉 @Lee", 3, { start: 8, end: 8, type: "deleteWordBackward" }).picked, [{ ...second, start: 3 }]);
  assert.deepEqual(replaceText(draft, 7, 7, "山").picked, [{ ...second, start: 9 }]);
  const changed = replaceText(draft, 5, 6, "a");
  assert.deepEqual(replaceText(changed, 5, 6, "e").picked, [second]);
  assert.deepEqual(readDraft(JSON.parse('{"text":"@Lee @Lee","picked":[{"name":"Lee","user":"grace"}]}')), { text: "@Lee @Lee", picked: [] });
  assert.deepEqual(editMessage({ ...draft, mentions: [second], everyone: false }).picked, [second]);
  assert.deepEqual(editMessage({ text: "@all @all", mentions: [], everyone: true }).picked, []);
  assert.deepEqual(editMessage({ text: "Hi @all", mentions: [], everyone: true }).picked, [{ start: 3, length: 4 }]);
});

test("grouped undo and redo restore proven ranges; identical historical text cannot add an ambiguous identity", async () => {
  const { createInputHistory } = await import("./mentions.ts");
  const track = createInputHistory();
  const selected = { text: "@Lee @Lee ", picked: [{ ref: ref("first"), start: 0, length: 4 }, { ref: ref("second"), start: 5, length: 4 }] };
  let state: ComposerDraft = selected;
  for (const letter of "notes") {
    const at = state.text.length;
    state = track(state, state.text + letter, at + 1, "insertText", { start: at, end: at, type: "insertText" });
  }
  const undo = track(state, selected.text, selected.text.length, "historyUndo");
  assert.deepEqual(undo.picked, selected.picked);
  assert.deepEqual(track(undo, state.text, state.text.length, "historyRedo").picked, selected.picked);
  // A same-text paste removes the second reference. Both versions of this text are now valid undo targets.
  const nameOnly = track(state, state.text, 9, "insertFromPaste", { start: 5, end: 9, type: "insertFromPaste" });
  const added = track(nameOnly, state.text + "!", state.text.length + 1, "insertText", { start: state.text.length, end: state.text.length, type: "insertText" });
  assert.deepEqual(track(added, state.text, state.text.length, "historyUndo").picked, [selected.picked[0]]);
  const newDraft = { text: "other", picked: [] };
  assert.deepEqual(track(newDraft, selected.text, 0, "historyUndo").picked, []);
});

test("a long undo group preserves shared references without reviving one that an earlier edit removed", async () => {
  const { createInputHistory } = await import("./mentions.ts");
  const track = createInputHistory();
  const picked = [{ ref: ref("lee"), start: 0, length: 4 }, { ref: ref("jo"), start: 5, length: 3 }];
  const initial = { text: "@Lee @Jo ", picked };
  let draft = track(initial, initial.text, 8, "insertFromPaste", { start: 5, end: 8, type: "insertFromPaste" });
  for (let i = 0; i < 150; i++) {
    const end = draft.text.length;
    draft = track(draft, draft.text + ".", end + 1, "insertText", { start: end, end, type: "insertText" });
  }
  assert.deepEqual(track(draft, initial.text, initial.text.length, "historyUndo").picked, [picked[0]]);
});
