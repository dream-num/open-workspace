import assert from "node:assert/strict";
import { test } from "node:test";
import { googleMeeting, workspaceMeeting } from "./meeting-link.ts";

test("only direct meeting links get the illustrated join action", () => {
  assert.equal(workspaceMeeting("#/meet/abc-defg-hij"), true);
  assert.equal(workspaceMeeting("#/meet/call/abc-defg-hij"), false);
  assert.equal(workspaceMeeting("#/meet"), false);
  assert.equal(googleMeeting("https://meet.google.com/abc-defg-hij?authuser=1"), true);
  for (const link of [
    "https://meet.google.com.example.com/abc-defg-hij",
    "https://meet.google.com@other.example/abc-defg-hij",
    "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com/lookup/abc-defg-hij",
    "https://meet.google.com/abc-defg-hij/elsewhere",
  ]) assert.equal(googleMeeting(link), false);
});
