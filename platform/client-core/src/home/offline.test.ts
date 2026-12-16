import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearFileOffline, isFileOffline, offlineFileIds, setFileOffline, toggleFileOffline } from "./offline.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.get(key) ?? null; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, value); }
}

describe("offline file preferences", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true, writable: true });
  });

  it("defaults ordinary files to off and toggles persistently", () => {
    assert.equal(isFileOffline("sheet-1"), false);
    assert.equal(toggleFileOffline("sheet-1"), true);
    assert.equal(isFileOffline("sheet-1"), true);
    assert.equal(offlineFileIds().has("sheet-1"), true);

    assert.equal(toggleFileOffline("sheet-1"), false);
    assert.equal(isFileOffline("sheet-1"), false);
    assert.equal(globalThis.localStorage.getItem("open-workspace:offline-files"), null);
  });

  it("refuses protected files and never writes their ids to localStorage", () => {
    assert.equal(setFileOffline("secret-1", true, true), false);
    assert.equal(toggleFileOffline("secret-1", true), false);
    assert.equal(isFileOffline("secret-1", true), false);
    assert.equal(globalThis.localStorage.getItem("open-workspace:offline-files"), null);

    // If a file later becomes protected, reading returns false and updating removes any prior entry.
    setFileOffline("later-secret", true, false);
    assert.equal(isFileOffline("later-secret", true), false);
    setFileOffline("later-secret", true, true);
    assert.equal(globalThis.localStorage.getItem("open-workspace:offline-files"), null);
  });

  it("clears removed file ids cleanly", () => {
    setFileOffline("sheet-2", true);
    clearFileOffline("sheet-2");
    assert.equal(isFileOffline("sheet-2"), false);
  });
});
