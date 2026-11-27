import assert from "node:assert/strict";
import { test } from "node:test";
import { appId } from "./fixtures.ts";
import { teamsConnector } from "./index.ts";

const requestUrl = `https://workspace.example.test/workspace-api/chat-platforms/teams/${appId}/events`;

test("the configuration names the Azure Bot, its endpoint, the portal's name for each credential and the Teams app (AGP-091)", () => {
  const { manifest, credentials } = teamsConnector();
  const written = manifest({ appName: "Workspace", installation: appId, requestUrl }) as Record<string, any>;
  assert.deepEqual(written.azureBot, { portal: "https://portal.azure.com", resource: "Azure Bot", appType: "SingleTenant", messagingEndpoint: requestUrl, channels: ["Microsoft Teams"] });
  assert.deepEqual(Object.keys(written.credentials), credentials.map(field => field.id));
  const app = written.teamsApp["manifest.json"];
  assert.equal(app.$schema, "https://developer.microsoft.com/json-schemas/teams/v1.31/MicrosoftTeams.schema.json");
  assert.equal(app.manifestVersion, "1.31");
  assert.equal(app.id, appId);
  assert.deepEqual(app.bots, [{ botId: appId, scopes: ["personal", "team", "groupChat"], supportsFiles: false, isNotificationOnly: false }]);
  assert.deepEqual(app.icons, { color: "color.png", outline: "outline.png" });
  assert.deepEqual(app.validDomains, ["workspace.example.test"]);
  assert.match(app.accentColor, /^#[0-9a-fA-F]{6}$/);
  assert.ok(app.description.short.length <= 80 && app.description.full.length <= 4000);
  for (const url of [app.developer.websiteUrl, app.developer.privacyUrl, app.developer.termsOfUseUrl]) assert.equal(url, "https://workspace.example.test");
  // The schema's limits on names hold for a long app name.
  const long = manifest({ appName: "A".repeat(120), installation: appId, requestUrl }) as Record<string, any>;
  const named = long.teamsApp["manifest.json"];
  assert.deepEqual([named.name.short.length, named.name.full.length, named.developer.name.length], [30, 100, 32]);
});

test("before the App ID is entered there is no endpoint and no Teams app yet", () => {
  const written = teamsConnector().manifest({ appName: "Workspace" }) as Record<string, any>;
  assert.equal(written.azureBot.messagingEndpoint, undefined);
  assert.equal(written.teamsApp, undefined);
});

test("only an HTTPS endpoint without credentials or a fragment is written", () => {
  const { manifest } = teamsConnector();
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment", "not an address"]) {
    assert.throws(() => manifest({ appName: "Workspace", installation: appId, requestUrl: url }), /Teams messaging endpoint/);
  }
});
