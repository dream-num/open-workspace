import assert from "node:assert/strict";
import { test } from "node:test";
import { projectNumber } from "./fixtures.ts";
import { googleChatConnector } from "./index.ts";

const requestUrl = `https://workspace.example.test/workspace-api/chat-platforms/googlechat/${projectNumber}/events`;

test("the configuration names the Chat API's settings, the HTTP endpoint with the project number as audience, and where each credential is read (AGP-091)", () => {
  const { manifest, credentials } = googleChatConnector();
  const written = manifest({ appName: "Workspace", installation: projectNumber, requestUrl }) as Record<string, any>;
  const configuration = written.googleCloud.chatApiConfiguration;
  assert.equal(written.googleCloud.api, "Google Chat API");
  assert.equal(configuration.buildAsWorkspaceAddOn, false);
  assert.equal(configuration.markupSyntax, "Chat");
  assert.deepEqual(configuration.connection, { httpEndpointUrl: requestUrl, authenticationAudience: "Project Number" });
  assert.deepEqual(written.googleCloud.serviceAccount, { roles: [], key: "JSON" });
  assert.deepEqual(Object.keys(written.credentials), credentials.map(field => field.id));
  // The console's limits: 25 characters for the name, 40 for the description.
  const long = manifest({ appName: "A".repeat(60), requestUrl }) as Record<string, any>;
  assert.equal(long.googleCloud.chatApiConfiguration.appName.length, 25);
  assert.ok(configuration.description.length <= 40);
});

test("before the project number is entered there is no endpoint, and only an HTTPS endpoint is written", () => {
  const { manifest } = googleChatConnector();
  assert.deepEqual((manifest({ appName: "Workspace" }) as Record<string, any>).googleCloud.chatApiConfiguration.connection, { authenticationAudience: "Project Number" });
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment", "not an address"]) {
    assert.throws(() => manifest({ appName: "Workspace", requestUrl: url }), /Google Chat HTTP endpoint/);
  }
});
